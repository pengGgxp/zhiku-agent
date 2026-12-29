"""创作提示词辅助沿用文本模型授权、路由与逐次计量。"""
from typing import Literal
from uuid import UUID, uuid5, NAMESPACE_URL

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select

from app.agent.conversation_context import estimate_request, input_budget
from app.billing import model_usage, workspace
from app.billing.amounts import decimal_string
from app.billing.credits import authorization_hold, authorization_hold_amount, settle_model_usage
from app.infra.db import sessionmaker
from app.model_catalog.providers import load_chat_key, request_chat_config
from app.model_catalog.routing import public_models
from app.model_runtime.client import OpenAICompatibleChatProvider
from app.models import BillingSnapshot, ModelUsageRequest


class PromptInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    request_id: UUID
    model_id: UUID
    rates: dict
    action: Literal["generate", "optimize"]
    text: str = Field(max_length=12000)
    references: int = Field(ge=0, le=8)


def run_prompt(db, access, payload: PromptInput, messages: list[dict], namespace: str):
    """按请求号防重，使用已确认的文本模型费率结算。"""
    uid = access.user_id
    key = uuid5(NAMESPACE_URL, f"{namespace}:{uid}:{payload.request_id}")
    config = request_chat_config(db, uid, payload.model_id)
    access.revalidate(db)
    if db.get(ModelUsageRequest, key) or db.scalar(select(BillingSnapshot.id).where(BillingSnapshot.request_id == key)):
        raise HTTPException(409, {"code": "prompt_already_accepted",
                                  "message": "该请求已受理，请在积分记录中核对，勿重复提交"})
    model = next((item for item in public_models(db, uid)["models"] if item["id"] == str(payload.model_id)), None)
    if not model or not payload.rates or model["prices"].get("chat") != payload.rates:
        raise HTTPException(409, "模型费率已变化，请重新打开并确认")
    budget = input_budget(config)
    if budget is not None and estimate_request(config, messages) > budget:
        raise HTTPException(422, "描述过长，请缩短后重试")
    provider = OpenAICompatibleChatProvider(config=config)
    factory = sessionmaker(bind=db.get_bind(), expire_on_commit=False)

    def load_route(route):
        with factory() as session:
            access.revalidate(session)
            return load_chat_key(session, route)

    provider.load_route = load_route
    metered = model_usage.enabled(db)
    hold = authorization_hold_amount()
    if metered:
        model_usage.start_request(db, uid, uid, key, UUID(config.provider_id), hold, model_id=payload.model_id)
        meter = model_usage.ModelMeter(factory, key)
    else:
        model_usage.settle_pending(db, uid, hold)
        workspace.operation_snapshot(db, uid, key, "model", capabilities=model_usage.CAPABILITIES,
                                     provider_id=UUID(config.provider_id), model_id=payload.model_id)
        authorization_hold(db, uid, uid, key, hold)
        meter = workspace.LegacyPriceMeter(factory, uid, key)
    db.commit()
    result = ""
    try:
        def invoke():
            return meter.invoke(provider, lambda: provider.complete(messages), messages)
        result = provider.invoke_routed(invoke, messages).strip()
    except Exception:
        raise HTTPException(502, "提示词生成未完成，请核对积分记录后重试") from None
    finally:
        with factory() as settled:
            if metered:
                credits = model_usage.finalize_request(settled, key, "completed" if result else "failed")
            else:
                credits = settle_model_usage(settled, uid, uid, key, workspace.legacy_call_usage(settled, uid, key), hold)
                workspace.finish_operation(settled, uid, key)
            settled.commit()
    if not result:
        raise HTTPException(502, "模型未返回提示词，请核对积分记录")
    return {"text": result, "credits": decimal_string(credits)}
