"""绑定服务端身份的图片工具，不允许模型参数选择用户或供应商。"""
import json
from uuid import UUID

from fastapi import HTTPException
from pydantic import ValidationError

from app.billing.amounts import amount, decimal_string, exact_charge
from app.billing.workspace import multiplier
from .presets import find
from .schemas import ImageInput
from .selection import agent_model_options, candidates, open_specs, resolve_agent_model, spec_key
from .tasks import create, owned, run, tool_read

LABELS = {"generate_image": "生成图片", "edit_image": "编辑图片"}


def specification_options(options, operation):
    """提供供对话模型选择的规格及用户售价，不暴露线路和成本。"""
    default = options[0][1].default_for(operation)
    specs = open_specs(options, operation)

    def user_price(quote, price):
        return exact_charge(1, price) * multiplier({"multiplier_percent": quote.sale_quote["account_multiplier_percent"]})

    prices = {pair: user_price(quote, price) for pair, (quote, _config, price) in specs.items()}
    preferred_price = prices.get(default)
    result = []
    for (size, quality), (_, config, _) in specs.items():
        preset = find(config.preset_id) or {}
        size_info = next((row for row in preset.get("sizes", ()) if row["value"] == size), {})
        quality_info = next((row for row in preset.get("qualities", ()) if row["value"] == quality), {})
        price = prices[(size, quality)]
        item = {"id": spec_key(size, quality), "size": size, "quality": quality,
                "credits_per_image": decimal_string(amount(price)), "default": (size, quality) == default}
        if preferred_price is not None:
            item["price_vs_default"] = "higher" if price > preferred_price else "lower" if price < preferred_price else "same"
        if size_info:
            item.update(aspect_ratio=size_info["ratio"], size_label=size_info["label"])
        if quality_info:
            item["quality_label"] = quality_info["label"]
        result.append(item)
    return result


def tools(db, access):
    result = []
    for name, operation in (("generate_image", "generate"), ("edit_image", "edit")):
        try:
            options = candidates(db, access.user_id, operation)
        except (HTTPException, ValidationError):
            continue
        specs = specification_options(options, operation)
        if not specs:
            continue
        config = options[0][1]
        properties = {"prompt": {"type": "string", "maxLength": 12000},
            "count": {"type": "integer", "minimum": 1, "maximum": config.max_count}}
        allowed_models = agent_model_options(db, operation)
        model_values = [value for option, model in allowed_models for value in (str(option.model_id), model.name)]
        if model_values:
            properties["model_id"] = {"type": "string", "enum": model_values,
                "description": "Optional standard image model ID. Options: " + json.dumps(
                    [{"id": str(option.model_id), "name": model.name, "description": option.description}
                     for option, model in allowed_models], ensure_ascii=False, separators=(",", ":"))}
        single_default = ""
        if len(specs) > 1 or not specs[0]["default"]:
            properties["specification"] = {"type": "string", "enum": [spec["id"] for spec in specs],
                "description": "Choose one complete size and quality option. Options: "
                    + json.dumps(specs, ensure_ascii=False, separators=(",", ":"))}
        else:
            single_default = "Only available option: " + json.dumps(specs[0], ensure_ascii=False, separators=(",", ":")) + ". "
        if operation == "edit":
            properties["references"] = {"type": "array", "minItems": 1, "maxItems": config.max_references,
                "items": {"type": "object", "properties": {"id": {"type": "string"}, "version": {"type": "integer", "minimum": 1}},
                          "required": ["id", "version"], "additionalProperties": False}}
        default = ("Omit specification unless the user's stated use or requirements call for another size or quality; omission uses the administrator default. "
                   if any(spec["default"] for spec in specs) else
                   "The administrator default is currently unavailable; do not silently substitute another specification. ")
        result.append({"type": "function", "function": {"name": name,
            "description": "Generate or edit only on the user's explicit request. Credits are charged per successful image. Wait for and use the saved result; never rerun an uncertain result. Read the image before claiming visual inspection. "
                + default + single_default + "Match the stated use (e.g. portrait poster or widescreen slide) to one listed combination; prefer suitable same-priced choices. Do not increase quality, resolution or price without a stated need. Never construct combinations. If nothing matches, explain the limitation.",
            "parameters": {"type": "object", "properties": properties, "required": ["prompt", *(["references"] if operation == "edit" else [])], "additionalProperties": False}}})
    return result


def execute(runtime, name, arguments, *, agent_tool_execution_id=None, check_active=None, on_progress=None):
    with runtime.factory() as db:
        access = runtime.access.revalidate(db)
        try:
            if (name not in LABELS or not isinstance(arguments, dict) or "operation" in arguments
                    or not runtime.request_id or agent_tool_execution_id is None):
                raise ValueError()
            operation = "edit" if name == "edit_image" else "generate"
            # 保留旧参数合法调用；新规格只有一个原子值，不能与旧字段混用。
            arguments = dict(arguments)
            requested_model = arguments.get("model_id")
            if requested_model is not None:
                model_id = resolve_agent_model(db, operation, requested_model)
                if model_id is None:
                    raise ValueError()
                arguments["model_id"] = str(model_id)
            if "specification" in arguments:
                key = arguments.pop("specification")
                if not isinstance(key, str) or {"size", "quality"} & arguments.keys() or ":" not in key:
                    raise ValueError()
                arguments["size"], arguments["quality"] = key.rsplit(":", 1)
            payload = ImageInput.model_validate({**arguments, "operation": operation})
            from ..agent.tool_jobs import validate_owner
            validate_owner(db, agent_tool_execution_id, access, request_id=runtime.request_id)
            task = create(db, access, payload, str(agent_tool_execution_id),
                agent_tool_execution_id=agent_tool_execution_id)
            def progress(value):
                if on_progress:
                    on_progress({"image_task": value, "summary": value["summary"]})
            from .tasks import notify
            notify(owned(db, access, UUID(task["task_id"])), progress)
            db.commit()
            run(task["task_id"], runtime.factory, agent_tool_execution_id=agent_tool_execution_id,
                check_active=check_active, on_progress=progress)
            db.expire_all()
            return tool_read(owned(db, runtime.access.revalidate(db), UUID(task["task_id"])))
        except (ValidationError, ValueError, TypeError):
            return {"error": "图片参数不完整，请检查提示词、规格和参考资源", "error_code": "image_arguments"}
        except HTTPException as exc:
            from ..agent.tool_errors import public_error
            return {"error": public_error(exc.detail), "status_code": exc.status_code}
