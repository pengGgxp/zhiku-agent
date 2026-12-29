"""#187 标准模型与站点供应商的离线维护命令，默认仅执行只读预检。"""

import argparse
from collections import Counter
from dataclasses import dataclass, field
from datetime import datetime, timezone
from hashlib import sha256
import hmac
import json
import re
import sys

from sqlalchemy import delete, func, or_, select, text, update
from sqlalchemy.exc import DBAPIError, SQLAlchemyError

from app.infra.config import get_settings
from app.integrations.mcp_client import MCPError, decrypt_headers, encrypt_headers
from app.model_catalog.removal_blockers import (
    FINISHED_EXECUTIONS, FINISHED_IMAGE_TASKS, FINISHED_SNAPSHOTS, FINISHED_THINKING_TESTS,
    FINISHED_TITLES, PROBE_RECOVERY_WINDOW,
)
from app.models import (
    AudioTask,
    BillingSnapshot, CatalogModel, CatalogModelSource, ContextOperation, Conversation, ConversationExecution,
    ConversationTitleTask, Document, DocumentStatus, ImageModelSettings, ImageTask, VideoTask, IngestionJob, JobState,
    LLMProviderConfig, ModelBillingSettings, ModelConnection, ModelUsageRequest, SearchModelSettings,
    SiteAuditEvent, SiteModelProvider, ThinkingTest, UsagePolicy, UserModelPolicy,
)
from app.operations.site_audit import record


AUDIT_ACTION = "models.catalog_reset"
RESET_VERSION = 1
_LOCK_TABLES = sorted({model.__tablename__ for model in (
    AudioTask,
    BillingSnapshot, CatalogModel, CatalogModelSource, ContextOperation, Conversation, ConversationExecution,
    ConversationTitleTask, Document, ImageModelSettings, ImageTask, VideoTask, IngestionJob, LLMProviderConfig,
    ModelBillingSettings, ModelConnection, ModelUsageRequest, SearchModelSettings, SiteAuditEvent,
    SiteModelProvider, ThinkingTest, UsagePolicy, UserModelPolicy,
)})


class ResetRefused(ValueError):
    """重置未执行，原因可安全显示给值班人员。"""


def _not_finished(column, states):
    return or_(column.is_(None), column.not_in(states))


def _blockers(db, now):
    audit = SiteAuditEvent.__table__
    finished = audit.alias()
    checked = {
        "active_conversations": select(Conversation.id).where(Conversation.active_request_id.is_not(None)),
        "conversation_executions": select(ConversationExecution.request_id).where(
            _not_finished(ConversationExecution.status, FINISHED_EXECUTIONS)),
        "conversation_title_tasks": select(ConversationTitleTask.conversation_id).where(
            _not_finished(ConversationTitleTask.status, FINISHED_TITLES)),
        "context_operations": select(ContextOperation.request_id).where(
            _not_finished(ContextOperation.status, ("completed", "failed", "interrupted", "cancelled"))),
        "video_tasks": select(VideoTask.id).where(VideoTask.status.not_in(("completed", "failed", "cancelled"))),
        "audio_tasks": select(AudioTask.id).where(AudioTask.request["operation"].as_string() == "generate",
            AudioTask.status.not_in(("completed", "cancelled", "failed"))),
        "image_tasks": select(ImageTask.id).where(or_(
            _not_finished(ImageTask.status, FINISHED_IMAGE_TASKS), ImageTask.settled.is_not(True))),
        "ingestion_jobs": select(IngestionJob.id).where(_not_finished(
            IngestionJob.state, (JobState.SUCCEEDED, JobState.FAILED, JobState.CANCELLED))),
        # pending 是已计量、等待积分的债务；继续保留，不靠现价重新结算。
        "model_usage_requests": select(ModelUsageRequest.request_id).where(
            _not_finished(ModelUsageRequest.status, ("settled", "pending"))),
        # 旧轮次子快照可能永久为 running；实际模型调用由根请求约束。
        "billing_snapshots": select(BillingSnapshot.id).where(
            _not_finished(BillingSnapshot.status, FINISHED_SNAPSHOTS), or_(
                BillingSnapshot.event_key.in_(("model", "image", "rerank")),
                BillingSnapshot.event_key.startswith("embedding:"))),
        "thinking_tests": select(ThinkingTest.request_id).where(
            _not_finished(ThinkingTest.status, FINISHED_THINKING_TESTS)),
        "paid_probes": select(audit.c.target_id).where(
            audit.c.target_type == "model_probe", audit.c.action == "models.probe_started",
            audit.c.created_at >= now - PROBE_RECOVERY_WINDOW,
            ~select(finished.c.id).where(finished.c.target_type == "model_probe",
                finished.c.action == "models.probe_finished", finished.c.target_id == audit.c.target_id).exists()
        ).distinct(),
    }
    return {name: count for name, query in checked.items()
            if (count := db.scalar(select(func.count()).select_from(query.subquery())))}


@dataclass
class _Plan:
    digest: hmac.HMAC
    counts: Counter = field(default_factory=Counter)
    changes: list = field(default_factory=list)
    execution_payloads: list = field(default_factory=list)

    def hash(self, value):
        data = json.dumps(value, default=str, ensure_ascii=True, sort_keys=True, separators=(",", ":"))
        self.digest.update(data.encode() + b"\n")

    def change(self, table, row, *, values=None):
        self.counts[table.name] += 1
        self.changes.append((table, tuple(row[key.name] for key in table.primary_key), values))

    def apply(self, db):
        for table, keys, values in self.changes:
            where = [column == value for column, value in zip(table.primary_key, keys, strict=True)]
            statement = delete(table) if values is None else update(table).values(**values)
            db.execute(statement.where(*where))
        for request_id, payload in self.execution_payloads:
            table = ConversationExecution.__table__
            db.execute(update(table).where(table.c.request_id == request_id).values(
                encrypted_payload=payload))


def _gather(db, plan, model, make_values, *, where=None):
    table = model.__table__
    query = select(table).order_by(*table.primary_key)
    if where is not None:
        query = query.where(where)
    for row in db.execute(query).mappings():
        plan.hash((table.name, dict(row)))
        values = make_values(row)
        if values is None or any(row[key] != value for key, value in values.items()):
            if values is not None and "version" in row:
                values["version"] = row.version + 1
            plan.change(table, row, values=values)


def _non_model_template(row):
    template = {} if row.template is None else row.template
    if not isinstance(template, dict):
        raise ResetRefused("无法辨认旧计费模板；请先核对数据完整性再预检。")
    return {name: value for name, value in template.items() if not name.startswith("llm_")}


def _strip_execution_credentials(headers, site_bindings):
    """只清理执行载荷的已知模型配置节点，不改搜索配置、消息和工具回执。"""
    payload = json.loads(headers["payload"])

    def visit(config):
        if not isinstance(config, dict) or not isinstance(config.get("fallback_configs", []), list):
            raise ValueError("invalid model configuration")
        managed = (config.get("site_provider_id") or config.get("catalog_model_id")
                   or config.get("provider_id") in site_bindings)
        changed = bool(managed and config.get("api_key"))
        if changed:
            config.pop("api_key")
        for fallback in config.get("fallback_configs", []):
            changed = visit(fallback) or changed
        return changed

    if visit(payload["config"]):
        return {**headers, "payload": json.dumps(payload)}
    return None


def _execution_credentials(db, plan, *, apply):
    site_bindings = set(map(str, db.scalars(select(LLMProviderConfig.id).where(
        LLMProviderConfig.site_provider_id.is_not(None)))))
    rows = db.execute(select(ConversationExecution.request_id, ConversationExecution.encrypted_payload).where(
        ConversationExecution.status.in_(FINISHED_EXECUTIONS), ConversationExecution.encrypted_payload != "")
        .order_by(ConversationExecution.request_id).execution_options(yield_per=500))
    for request_id, encoded in rows:
        try:
            payload = _strip_execution_credentials(decrypt_headers(encoded), site_bindings)
        except (MCPError, KeyError, TypeError, ValueError, RecursionError):
            raise ResetRefused("无法检查历史对话执行凭据；请核对历史加密密钥与数据完整性后再预检。") from None
        if payload is not None:
            plan.hash(("execution_credentials", request_id, encoded))
            plan.counts["conversation_execution_credentials"] += 1
            if apply:
                try:
                    plan.execution_payloads.append((request_id, encrypt_headers(payload)))
                except MCPError:
                    raise ResetRefused("无法重新加密保留的对话数据；未执行重置。") from None


def _plan(db, secret, target, now, *, include_execution_credentials, apply):
    plan = _Plan(hmac.new(secret, digestmod=sha256))
    plan.hash(("catalog-reset", RESET_VERSION, target))

    # JSON 里的历史映射与空间描述不全受外键保护，保留惰性身份，不复用内部 UUID。
    _gather(db, plan, CatalogModel, lambda row: {
        "retired_at": row.retired_at or now, "capabilities": [], "prices": {}, "cost_prices": {},
        "technical_parameters": {}, "sales_multiplier": 1, "template_version": None,
        "source_metadata": {}, "source_key": None, "canonical_model_id": None,
    })
    _gather(db, plan, CatalogModelSource, lambda row: {
        "retired_at": row.retired_at or now, "source_metadata": {}, "parameter_baseline": {}, "price_baseline": {},
    })
    _gather(db, plan, SiteModelProvider, lambda row: {
        "deleted_at": row.deleted_at or now, "enabled": False, "published": False, "capabilities": None,
        "multiplier_override": None, "priority": 100, "legacy_prices": {}, "legacy_cost_prices": {},
        "embedding_revision": None, "embedding_dimension": None, "supports_chat": False,
        "supports_images": False, "image_config": {}, "thinking_config": {}, "thinking_version": 0,
        "context_capacity": None, "max_output_tokens": None, "technical_parameters": {},
    })
    _gather(db, plan, ModelConnection, lambda row: {
        "deleted_at": row.deleted_at or now, "enabled": False, "encrypted_api_key": "", "base_url": "",
        "website_url": "", "default_multiplier": 1, "timeout_seconds": 60,
    })
    _gather(db, plan, LLMProviderConfig, lambda _row: {
        "active": False, "enabled": False, "encrypted_api_key": "", "base_url": "", "source_price_version": None,
    }, where=LLMProviderConfig.site_provider_id.is_not(None))
    _gather(db, plan, UsagePolicy, lambda _row: None, where=UsagePolicy.provider_id.in_(
        select(LLMProviderConfig.id).where(LLMProviderConfig.site_provider_id.is_not(None))))
    # 只清除默认偏好；保留账号倍率和不再参与准入的旧名单。
    _gather(db, plan, UserModelPolicy, lambda _row: {"default_model": None})
    _gather(db, plan, ModelBillingSettings, lambda row: {
        "default_provider_id": None, "template": _non_model_template(row),
    })
    _gather(db, plan, ImageModelSettings, lambda _row: {
        "generate_model_id": None, "edit_model_id": None,
        "generate_legacy_mapping_id": None, "edit_legacy_mapping_id": None,
    })
    _gather(db, plan, SearchModelSettings, lambda _row: {"embedding_model_id": None, "rerank_model_id": None})
    # 报价、使用量、产物（包括待重新交付的加密图片）及历史时间戳均不改写。
    table = ImageTask.__table__
    for row in db.execute(select(table.c.id, table.c.encrypted_credentials).where(
            table.c.encrypted_credentials != "", table.c.settled.is_(True),
            table.c.status.in_(FINISHED_IMAGE_TASKS)).order_by(table.c.id)).mappings():
        plan.hash(("image_credentials", dict(row)))
        plan.change(table, row, values={"encrypted_credentials": "", "updated_at": table.c.updated_at})
    if include_execution_credentials:
        _execution_credentials(db, plan, apply=apply)
    return plan


def _reset(db, *, secret, target, confirm=None, now=None):
    """在调用者已建立一致快照或持有排他锁的事务中进行预检或执行。"""
    now = now or datetime.now(timezone.utc)
    blockers = _blockers(db, now)
    plan = _plan(db, secret, target, now, include_execution_credentials=not blockers,
                 apply=not blockers and confirm is not None)
    # 现有受管索引不迁移，也不与同名或同维度的新空间混用。
    spaces = db.execute(select(Document.id, Document.embedding_space_key, Document.embedding_space).where(
        Document.is_active.is_(True), Document.status == DocumentStatus.READY,
        Document.embedding_space["type"].as_string() == "managed").order_by(Document.id))
    managed_indexes = 0
    for doc_id, space_key, descriptor in spaces:
        plan.hash(("active_managed_index", doc_id, space_key, descriptor))
        managed_indexes += 1
    fingerprint = plan.digest.hexdigest()
    result = {"target": target, "counts": dict(sorted(plan.counts.items())), "blockers": blockers,
              "preserved_managed_document_indexes": managed_indexes, "changed": False}
    if confirm is None:
        return {**result, "status": "blocked" if blockers else "preview",
                "confirmation": None if blockers or not plan.counts else fingerprint}
    if blockers:
        return {**result, "status": "blocked"}
    previous = db.scalar(select(SiteAuditEvent.id).where(
        SiteAuditEvent.action == AUDIT_ACTION, SiteAuditEvent.target_type == "model_catalog",
        SiteAuditEvent.target_id == confirm).limit(1))
    if not plan.counts and previous is not None:
        return {**result, "status": "already_empty"}
    if previous is not None or not hmac.compare_digest(confirm, fingerprint):
        raise ResetRefused("确认值已使用或与当前预检快照不符；请重新预检。")
    if not plan.counts:
        return {**result, "status": "already_empty"}
    plan.apply(db)
    record(db, None, AUDIT_ACTION, "model_catalog", fingerprint, details={
        "source": "server_console", "version": RESET_VERSION, "fields": result["counts"],
        "count": sum(plan.counts.values()),
    })
    return {**result, "status": "reset", "changed": True}


def run(factory, *, secret, confirm=None, offline=False):
    """管理独立 PostgreSQL 事务；提交成功后才返回执行结果。"""
    if confirm is not None and (not offline or not re.fullmatch(r"[0-9a-f]{64}", confirm)):
        raise ResetRefused("执行需要 --offline 及预检给出的完整 --confirm 值。")
    with factory.begin() as db:
        if db.get_bind().dialect.name != "postgresql":
            raise ResetRefused("此维护命令仅支持 PostgreSQL。")
        if confirm is None:
            db.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY"))
        else:
            db.execute(text("SET TRANSACTION ISOLATION LEVEL READ COMMITTED"))
        database, schema, oid, address, port = db.execute(text(
            "SELECT current_database(), current_schema(), oid, inet_server_addr()::text, current_setting('port') "
            "FROM pg_catalog.pg_database WHERE datname = current_database()"
        )).one()
        if not schema:
            raise ResetRefused("无法确定数据库维护范围的 schema。")
        # 不让缺表时的默认搜索路径落到另一个 schema（例如 CI 之外的业务表）。
        quoted = db.connection().dialect.identifier_preparer.quote_identifier(schema)
        db.execute(text("SELECT set_config('search_path', :path, true)"), {"path": f"{quoted}, pg_catalog, pg_temp"})
        qualified = ", ".join(f'{quoted}."{table}"' for table in _LOCK_TABLES)
        present = set(db.scalars(text(
            "SELECT relname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace "
            "WHERE n.nspname = :schema AND c.relkind IN ('r', 'p')"
        ), {"schema": schema}))
        if not set(_LOCK_TABLES) <= present:
            raise ResetRefused("所选 schema 缺少维护所需的表；请核对数据库与迁移版本。")
        if confirm is not None:
            try:
                # 不等候业务写事务，也不依赖每个配置入口都使用同一行级锁。
                db.execute(text(f"LOCK TABLE {qualified} IN EXCLUSIVE MODE NOWAIT"))
            except DBAPIError as exc:
                if getattr(exc.orig, "sqlstate", None) == "55P03":
                    raise ResetRefused("数据库仍有维护范围内的写入或加锁事务；请排空后重新预检。") from None
                raise
        url = db.connection().engine.url
        return _reset(db, secret=secret, target={"host": url.host, "configured_port": url.port,
                     "database": database, "schema": schema,
                     "server_address": address, "port": port, "database_oid": oid}, confirm=confirm)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--offline", action="store_true", help="确认 API、Worker 和调度器已停止")
    parser.add_argument("--confirm", metavar="预检确认值", help="按完全一致的预检快照执行重置")
    args = parser.parse_args(argv)
    if args.confirm is not None and (not args.offline or not re.fullmatch(r"[0-9a-f]{64}", args.confirm)):
        parser.error("执行需要 --offline 及预检给出的完整 --confirm 值。")
    from app.infra.db import SessionLocal

    config = get_settings()
    key = config.site_config_encryption_key or config.auth_secret_key or config.mcp_credential_key
    try:
        if not key or not key.get_secret_value():
            raise ResetRefused("缺少用于生成跨进程确认值的站点密钥配置。")
        result = run(SessionLocal, secret=key.get_secret_value().encode(), confirm=args.confirm, offline=args.offline)
    except ResetRefused as exc:
        print(str(exc), file=sys.stderr)
        return 2
    except SQLAlchemyError:
        # 数据库驱动异常可能包含凭据、历史载荷或 SQL 参数，不输出原文。
        print("数据库操作失败；请核对连接、当前迁移版本和维护权限后重新预检。", file=sys.stderr)
        return 2
    print(json.dumps(result, ensure_ascii=False, sort_keys=True))
    return 2 if result["blockers"] else 0


if __name__ == "__main__":
    sys.exit(main())
