"""登记既有音频对象，不改动存储内容；同一份样音只登记一次。"""
import sqlalchemy as sa
from alembic import op

revision = "0102_audio_files"
down_revision = "0101_business_files"
branch_labels = depends_on = None


def upgrade():
    # 同一对象如有不同的归属或摘要，主键冲突会阻止迁移，避免静默覆盖。
    op.execute("""
        INSERT INTO business_files (object_key, account_id, domain, size_bytes, content_type, content_hash)
        SELECT object_key, account_id, 'audio', size_bytes, content_type, receipt->>'sha256'
          FROM audio_tasks WHERE object_key IS NOT NULL
        UNION
        SELECT object_key, account_id, 'audio', size_bytes, content_type, content_hash
          FROM audio_voices WHERE object_key IS NOT NULL
    """)
    for table in ("audio_tasks", "audio_voices"):
        op.create_foreign_key(f"fk_{table}_file", table, "business_files", ["object_key"], ["object_key"])


def downgrade():
    for table in ("audio_tasks", "audio_voices"):
        op.drop_constraint(f"fk_{table}_file", table, type_="foreignkey")
    op.execute(sa.text("""
        DELETE FROM business_files WHERE domain = 'audio' AND object_key IN (
            SELECT object_key FROM audio_tasks UNION SELECT object_key FROM audio_voices
        )
    """))
