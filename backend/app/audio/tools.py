"""只读查询当前账号可用的音频能力和最终售价。"""
from pydantic import BaseModel, ConfigDict
from sqlalchemy import select

from app.integrations.business_tools import BusinessTool
from app.model_catalog.audio import AUDIO, AudioCapability
from app.model_catalog.routing import public_models
from app.models import CatalogModel


class AudioQuery(BaseModel):
    model_config = ConfigDict(extra="forbid")
    capability: AudioCapability | None = None


def audio_models(db, access, query, **_):
    selected = (query.capability,) if query.capability else AUDIO
    return {"models": public_models(db, access.user_id, capabilities=selected)["models"]}


def declarations(db, access):
    if any(set(caps or ()) & set(AUDIO) for caps in db.scalars(
            select(CatalogModel.capabilities).where(CatalogModel.retired_at.is_(None)))):
        yield BusinessTool("audio_models", "查看音频模型", "查询当前可用的音频能力、限制和各计量项积分。",
                           AudioQuery, audio_models)
