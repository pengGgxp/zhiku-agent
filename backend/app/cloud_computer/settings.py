"""云电脑配置请求与展示字段，不返回密钥。"""
from decimal import Decimal
from pydantic import BaseModel, ConfigDict, Field, SecretStr, model_validator
from app.billing.amounts import CreditRate


class Configuration(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    region: str = Field(default="", max_length=60, pattern=r"^([a-z0-9]+(-[a-z0-9]+)*)?$")
    template: str = Field(default="", max_length=200, pattern=r"^[a-zA-Z0-9._/-]*$")
    specification: str = Field(default="", max_length=120)
    credits_per_minute: CreditRate | None = Decimal("1")
    idle_seconds: int = Field(default=600, ge=60, le=1800)
    max_seconds: int = Field(default=3600, ge=300, le=3600)
    blocked_hosts: list[str] = Field(default_factory=list, max_length=100)
    oss_role_arn: str = Field(default="", max_length=256,
        pattern=r"^(acs:ram::[0-9]+:role/[A-Za-z0-9._/-]+)?$")

    @model_validator(mode="after")
    def valid(self):
        import ipaddress
        import re
        if self.idle_seconds > self.max_seconds:
            raise ValueError("闲置时间不能超过最长运行时间")
        for host in self.blocked_hosts:
            try:
                ipaddress.ip_network(host, strict=False)
            except ValueError:
                if not re.fullmatch(r"[a-zA-Z0-9](?:[a-zA-Z0-9.-]{0,251}[a-zA-Z0-9])?", host):
                    raise ValueError("禁止访问地址只能填写域名、IP 或网段")
        return self


class SettingsInput(Configuration):
    version: int = Field(ge=0)
    enabled: bool
    api_key: SecretStr | None = None
    clear_api_key: bool = False


def settings_read(row):
    return {"version": row.version if row else 0, "enabled": bool(row and row.enabled),
        "has_api_key": bool(row and row.encrypted_api_key),
        **Configuration.model_validate(row.config if row else {}).model_dump(mode="json")}
