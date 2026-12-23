import base64
from decimal import Decimal
from types import SimpleNamespace
from unittest.mock import Mock
from uuid import uuid4

import pytest
from cryptography.fernet import Fernet

from app.billing import credits
from app.images import tasks
from app.integrations import mcp_client
from app.model_catalog import providers


@pytest.mark.parametrize('count', [0, 2])
def test_legacy_image_settlement_once(monkeypatch, count):
    row = SimpleNamespace(id=uuid4(), model_id=uuid4(), account_id=uuid4(), actor_user_id=uuid4(),
                          settled=False, snapshot={'rate': '1.25', 'model_version': 3},
                          held_credits=4, payload={'operation': 'edit'})
    db = Mock()
    db.scalar.return_value = None
    for name in ('ensure_account', 'release_hold', '_entry'):
        monkeypatch.setattr(credits, name, getattr(db, name))
    tasks.settle(db, row, count)
    tasks.settle(db, row, count)
    assert [call[0] for call in db.method_calls] == (
        ['ensure_account', 'scalar', 'release_hold'] + (['_entry'] if count else []) + ['add', 'flush'])
    db.release_hold.assert_called_once_with(db, row.account_id, row.actor_user_id, row.id, 4)
    event = db.add.call_args.args[0]
    assert event.capability == 'image_edit' and event.units == count
    assert event.idempotency_key == f'image:{row.id}:usage'
    assert event.credits == row.charged_credits == Decimal('1.25') * count
    if count:
        assert db._entry.call_args.kwargs['amount'] == -event.credits
        assert db._entry.call_args.kwargs['idempotency_key'] == f'image:{row.id}:charge'


def test_image_output_uses_existing_format(monkeypatch):
    cipher = Fernet(Fernet.generate_key())
    monkeypatch.setattr(mcp_client, '_cipher', lambda: cipher)
    raw = bytes(range(256))
    encoded = base64.b64encode(raw).decode()
    assert tasks._open_output(providers._encrypt_api_key(encoded)) == raw
    assert providers._decrypt_api_key(tasks._seal_output(raw)) == encoded
