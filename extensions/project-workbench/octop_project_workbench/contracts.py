from __future__ import annotations

from typing import Annotated, Literal

from pydantic import BaseModel, Field, StringConstraints, model_validator

Key = Annotated[str, StringConstraints(min_length=1, max_length=128, pattern=r"^[A-Za-z0-9_-]+$")]


class DeliveryInput(BaseModel):
    format: Literal["md", "csv"]
    headers: list[
        Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=80)]
    ] = Field(default_factory=list, max_length=24)

    @model_validator(mode="after")
    def validate_headers(self):
        if self.headers and self.format != "csv":
            raise ValueError("CSV headers require CSV output")
        if len(set(self.headers)) != len(self.headers):
            raise ValueError("CSV headers must be unique")
        return self
