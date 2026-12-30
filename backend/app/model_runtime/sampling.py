"""管理单轮模型采样的交互式传输与中断恢复。"""
import asyncio
from contextlib import contextmanager
from contextvars import ContextVar
from hashlib import sha256
import time

import httpx
from httpx_sse import EventSource

from .client import LLMContextCapacityError, LLMNotExecutedError, LLMPermanentError, LLMProviderError
from app.infra.upstream_retries import context_capacity_failure, model_failure, retry_after, task_deadline

SAMPLING_RETRIES = 5
EVENT_IDLE_SECONDS = 300
_check_active = ContextVar("chat_sampling_check_active", default=None)
_diagnostic = ContextVar("chat_sampling_diagnostic", default=None)
_image_state = ContextVar("chat_sampling_images", default=None)


def reference_only(part):
    state = _image_state.get()
    return part.get("reference_only") or (state and part["attachment_id"] in state["rejected"])


def record_image(part, count):
    state = _image_state.get()
    if state is None:
        return
    if count:
        state["sent"].add(part["attachment_id"])
    images = _diagnostic.get().setdefault("images", [])
    if len(images) < 16:
        images.append({"width": part.get("width"), "height": part.get("height"),
                       "parts": count, "mode": "reference" if not count else "tiles" if count > 1 else "inline"})


class SamplingError(LLMProviderError):
    def __init__(self, message, category="connection", after=None):
        super().__init__(message)
        self.category, self.after = category, after


class RetryableRejection(SamplingError, LLMNotExecutedError):
    """明确未执行，可切换等价线路，也可原地重试。"""


class AuthenticationError(LLMPermanentError):
    pass


def retry_failure(error):
    """采样和计量共用判断，不重试本地业务异常或明确拒绝。"""
    if isinstance(error, SamplingError):
        return True
    return (active_check() is not None and isinstance(error, LLMProviderError)
            and not isinstance(error, (LLMPermanentError, LLMContextCapacityError, LLMNotExecutedError)))


def stream_closed():
    if _check_active.get() is None:
        return LLMProviderError("模型响应未完成，请继续提交")
    return SamplingError("模型连接已中断，可以继续提交")


def stream_error(error):
    if isinstance(error, (httpx.TransportError, TimeoutError)) and _check_active.get() is not None:
        return stream_closed()
    return LLMProviderError("模型流式连接或响应异常，请继续提交")


def incomplete_response(reason):
    if reason in {"content_filter", "content_policy_violation", "SAFETY", "RECITATION",
                  "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "refusal"}:
        return LLMPermanentError("模型无法生成部分内容，请调整请求后继续")
    if reason in {"length", "max_output_tokens", "max_tokens", "MAX_TOKENS"}:
        return LLMPermanentError("本次回答达到输出长度上限，可以要求继续或缩小任务范围")
    return LLMProviderError("模型响应未完成，请继续提交")


def upstream_error(error, *, status=None, after=None):
    if _check_active.get() is None:
        return model_failure(status=status) if status else LLMProviderError("模型流式调用失败")
    error = error if isinstance(error, dict) else {}
    codes = {str(error.get(key) or "").lower() for key in ("code", "type", "status")}
    diagnostic = _diagnostic.get()
    if diagnostic is not None:
        # 非标准字段可能含请求内容，只保留可聚类的指纹或状态码。
        code = str(error.get("code") or error.get("status") or error.get("type") or "").lower()
        diagnostic["error_code"] = (code if len(code) == 3 and code.isascii() and code.isdigit()
                                    else sha256(code.encode("utf-8", "replace")).hexdigest()[:12] if code else "missing")
        if status is not None:
            diagnostic["http_status"] = status
    if codes & {"context_length_exceeded", "context_window_exceeded", "prompt_too_long", "input_too_long"}:
        return LLMContextCapacityError("请求超出模型上下文容量")
    if codes & {"usage_accounting_failed", "usage_not_available"}:
        return LLMPermanentError("暂时无法确认本次模型用量，请联系管理员核对")
    if codes & {"content_filter", "content_policy_violation"}:
        return incomplete_response("content_filter")
    if status == 401 or codes & {"401", "invalid_api_key", "authentication_error", "unauthenticated"}:
        return AuthenticationError("当前模型的凭据不可用，请切换模型或联系管理员")
    if status == 403 or codes & {"403", "permission_error", "permission_denied"}:
        return LLMPermanentError("当前模型的授权不可用，请切换模型或联系管理员")
    if codes & {"websocket_message_too_large", "websocket_upgrade_required", "websocket_connection_limit_reached"}:
        return SamplingError("模型连接需要切换传输方式", "http_fallback", after)
    if codes & {"insufficient_quota", "billing_hard_limit_reached", "usage_limit_reached"}:
        return LLMPermanentError("当前模型额度已用尽，请切换模型或联系管理员")
    if status == 429:
        return RetryableRejection("模型服务繁忙，可以稍后继续提交", "busy", after)
    if codes & {"rate_limit_exceeded", "rate_limit_error", "resource_exhausted",
                                "overloaded_error", "engine_overloaded"}:
        return SamplingError("模型服务繁忙，可以稍后继续提交", "busy", after)
    if (status is not None and 500 <= status < 600) or codes & {"server_error", "internal_server_error"}:
        return SamplingError("模型服务暂不可用，可以稍后继续提交", "busy", after)
    state = _image_state.get()
    if (state and state["sent"] and status in (None, 400, 413, 422)
            and not codes & {"429", "503"}
            and codes & {"invalid_image", "invalid_image_url", "invalid_image_format", "image_too_large",
                         "image_too_small", "unsupported_image_format", "invalid_image_size",
                         "invalid_image_dimensions", "image_parse_error", "too_many_images",
                         "invalid_base64_image", "image_input_not_supported"}):
        return SamplingError("模型拒绝图片输入，改用文件引用", "image_rejected", after)
    return SamplingError("模型调用异常，请稍后重试", "upstream", after)


def wait(seconds, check_active):
    end = time.monotonic() + seconds
    while (remaining := end - time.monotonic()) > 0:
        check_active()
        time.sleep(min(.2, remaining))
    check_active()


def sample(invoke, check_active, notify, *, provider=None, wait_for=None, remember_images=None):
    wait_for = wait_for or wait
    deadline = task_deadline()
    diagnostic = {"attempts": 0, "exit_reason": "running"}

    def check():
        check_active()
        if deadline is not None and time.monotonic() >= deadline:
            diagnostic["exit_reason"] = "deadline"
            raise LLMPermanentError("任务已超时，请发送“继续”接着处理")

    token = _check_active.set(check)
    diagnostic_token = _diagnostic.set(diagnostic)
    images = {"sent": set(), "rejected": set()}
    image_token = _image_state.set(images)
    if provider is not None:
        provider.sampling_diagnostic = diagnostic
    try:
        checked_credentials = False
        for attempt in range(SAMPLING_RETRIES + 1):
            check()
            diagnostic["attempts"] = attempt + 1
            diagnostic.pop("error_code", None)
            diagnostic.pop("http_status", None)
            diagnostic.pop("images", None)
            images["sent"].clear()
            try:
                result = invoke(attempt)
                diagnostic["exit_reason"] = "completed"
                return result
            except AuthenticationError:
                if attempt == SAMPLING_RETRIES or getattr(getattr(provider, "config", None), "catalog_model_id", None):
                    diagnostic["exit_reason"] = "authentication"
                    raise
                refresh = getattr(provider, "refresh_credentials", None)
                if checked_credentials or refresh is None or not refresh():
                    diagnostic["exit_reason"] = "authentication"
                    raise
                checked_credentials = True
                socket = getattr(provider, "responses_socket", None)
                if socket:
                    socket.close()
                    socket.routing_token = None
            except LLMProviderError as failure:
                if not retry_failure(failure):
                    if diagnostic["exit_reason"] != "deadline":
                        diagnostic["exit_reason"] = "not_retryable"
                    raise
                error = failure if isinstance(failure, SamplingError) else SamplingError("模型响应异常", "response")
                diagnostic["category"] = error.category
                if error.category == "image_rejected":
                    check()
                    images["rejected"].update(images["sent"])
                    diagnostic["image_fallback"] = True
                    if remember_images:
                        remember_images(images["sent"])
                if attempt == SAMPLING_RETRIES:
                    diagnostic["exit_reason"] = "exhausted"
                    raise SamplingError("已重试 5 次，仍未获得完整回答。请稍后发送“继续”接着处理", error.category) from None
                socket = getattr(provider, "responses_socket", None)
                if socket and not socket.fallback and error.category == "http_fallback":
                    socket.switch_to_http()
                delay = error.after if error.after is not None else 2 ** attempt
                check()
                if deadline is not None and time.monotonic() + delay >= deadline:
                    diagnostic["exit_reason"] = "deadline"
                    raise LLMProviderError("剩余任务时间不足，请稍后发送“继续”接着处理") from None
                notify({"category": error.category, "attempt": attempt + 1,
                        "max_attempts": SAMPLING_RETRIES, "wait_seconds": delay})
                wait_for(delay, check)
    except BaseException:
        if diagnostic["exit_reason"] == "running":
            diagnostic["exit_reason"] = "cancelled"
        raise
    finally:
        _image_state.reset(image_token)
        _diagnostic.reset(diagnostic_token)
        _check_active.reset(token)


def active_check():
    return _check_active.get()


def run_transport(runner, operation, check_active, *, idle=None):
    async def poll():
        task = asyncio.ensure_future(operation)
        try:
            async with asyncio.timeout(idle):
                while not task.done():
                    await asyncio.wait({task}, timeout=.25)
                    if not task.done():
                        check_active()
                return task.result()
        finally:
            if not task.done():
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
    return runner.run(poll())


class _Stream:
    """Drive an async transport from the existing synchronous agent worker."""
    def __init__(self, runner, response, check_active):
        self.runner, self.response, self.check_active = runner, response, check_active
        self.status_code, self.headers = response.status_code, response.headers

    def read(self):
        try:
            return run_transport(self.runner, self.response.aread(), self.check_active, idle=EVENT_IDLE_SECONDS)
        except TimeoutError as error:
            raise stream_closed() from error

    def iter_sse(self):
        events = EventSource(self.response).aiter_sse()
        try:
            while True:
                try:
                    yield run_transport(self.runner, anext(events), self.check_active, idle=EVENT_IDLE_SECONDS)
                except StopAsyncIteration:
                    return
                except TimeoutError as error:
                    raise stream_closed() from error
        finally:
            self.runner.run(events.aclose())


def stream_events(response):
    return response.iter_sse() if isinstance(response, _Stream) else EventSource(response).iter_sse()


@contextmanager
def model_stream(provider, method, url, **kwargs):
    check_active = _check_active.get()
    if check_active is None:
        from app.infra.upstream_retries import model_stream as shared_stream
        with shared_stream(provider, method, url, **kwargs) as response:
            yield response
        return
    routed = bool(getattr(getattr(provider, "config", None), "catalog_model_id", None))
    with asyncio.Runner() as runner:
        client = httpx.AsyncClient(timeout=httpx.Timeout(None, connect=15))
        try:
            check_active()
            provider.check_available()
            provider.request_observation = {"attempts": getattr(provider, "sampling_diagnostic", {}).get("attempts", 1),
                                            "accepted_response": False}
            manager = client.stream(method, url, **{key: value for key, value in kwargs.items() if key != "timeout"})
            try:
                response = run_transport(runner, manager.__aenter__(), check_active)
            except (httpx.TimeoutException, httpx.NetworkError, httpx.RemoteProtocolError) as error:
                not_sent = isinstance(error, (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout))
                provider.request_observation["uncertain"] = not not_sent
                if not_sent:
                    raise RetryableRejection("模型连接未能建立", "network_wait") from None
                raise stream_closed() from None
            transport = _Stream(runner, response, check_active)
            try:
                if response.status_code < 400:
                    provider.request_observation["accepted_response"] = True
                    yield transport
                    return
                after = retry_after(response.headers.get("retry-after"))
                if response.status_code in (400, 413, 422, 429):
                    transport.read()
                try:
                    error_body = response.json()
                except (ValueError, httpx.ResponseNotRead):
                    error_body = {}
                error = error_body.get("error", {}) if isinstance(error_body, dict) else {}
                failure = context_capacity_failure(response) or upstream_error(
                    error, status=response.status_code, after=after)
                if routed and response.status_code == 401:
                    raise LLMNotExecutedError(str(failure)) from None
                raise failure from None
            finally:
                runner.run(manager.__aexit__(None, None, None))
        finally:
            runner.run(client.aclose())
