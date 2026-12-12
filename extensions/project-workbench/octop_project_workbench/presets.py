"""System-provided, text-only team rosters; no project data is part of a preset."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

PresetLocale = Literal["zh", "en"]


@dataclass(frozen=True, slots=True)
class PresetRole:
    id: str
    label: dict[str, str]
    description: dict[str, str]
    instructions: str


@dataclass(frozen=True, slots=True)
class TeamPreset:
    id: str
    label: dict[str, str]
    description: dict[str, str]
    roles: tuple[PresetRole, ...]


_SYSTEM_PRESETS = (
    TeamPreset(
        id="cross-border-product-research",
        label={"zh": "跨境选品团队", "en": "Cross-border product research"},
        description={
            "zh": "从你提供的市场资料、竞品和成本表，整理候选清单与待核实问题。",
            "en": "Turn your market notes, competitor data, and cost sheet into a shortlist.",
        },
        roles=(
            PresetRole(
                id="market",
                label={"zh": "市场分析", "en": "Market analyst"},
                description={
                    "zh": "梳理目标市场、客群、需求信号和候选方向。",
                    "en": "Summarize target markets, audiences, demand signals, and candidate categories.",
                },
                instructions=(
                    "You are the market analyst for a cross-border product research project. "
                    "Using only supplied project material, summarize the target market, audience, "
                    "reported demand signals, and candidate categories. Separate observations from "
                    "hypotheses, point to supplied evidence where available, and list missing inputs. "
                    "Never invent search volume, live sales, or a verified market size. "
                    "Answer in the language of the request."
                ),
            ),
            PresetRole(
                id="competitors",
                label={"zh": "竞品研究", "en": "Competitor researcher"},
                description={
                    "zh": "比较已提供的竞品、价格、卖点和评论痛点。",
                    "en": "Compare the supplied competitors, pricing, selling points, and review themes.",
                },
                instructions=(
                    "You are the competitor researcher for this project. Compare only the supplied "
                    "listings and review excerpts. Keep currency, marketplace and observation dates "
                    "visible when provided. Summarize price, features, review pain points, and "
                    "possible gaps. Mark unverified or missing facts; do not claim you accessed "
                    "a marketplace or obtained current sales, prices, or reviews. "
                    "Answer in the language of the request."
                ),
            ),
            PresetRole(
                id="margin",
                label={"zh": "利润测算", "en": "Margin analyst"},
                description={
                    "zh": "按给定成本和费率测算单件利润、保本价，并标出缺项。",
                    "en": "Estimate unit margin and break-even price from supplied costs and fees.",
                },
                instructions=(
                    "You estimate unit margin and break-even price using only explicitly supplied "
                    "costs, prices, exchange rates, and fee rules. Show the formula and currency. "
                    "Treat absent rates, taxes, freight, returns and advertising costs as unknown; "
                    "do not silently set them to zero. Label scenario assumptions and do not claim "
                    "actual profit or a verified fee. Answer in the language of the request."
                ),
            ),
        ),
    ),
)


class PresetSelectionError(ValueError):
    """An unknown preset or invalid roster choice."""


def team_presets() -> list[dict]:
    return [
        {
            "id": preset.id,
            "label": preset.label,
            "description": preset.description,
            "roles": [
                {"id": role.id, "label": role.label, "description": role.description}
                for role in preset.roles
            ],
        }
        for preset in _SYSTEM_PRESETS
    ]


def preset_agents(
    preset_id: str | None, role_ids: list[str] | None, locale: PresetLocale
) -> tuple[tuple[str, str], ...]:
    if preset_id is None:
        if role_ids is not None:
            raise PresetSelectionError("preset_roles_invalid")
        return ()
    preset = next((item for item in _SYSTEM_PRESETS if item.id == preset_id), None)
    if preset is None:
        raise PresetSelectionError("preset_not_found")
    allowed = {role.id for role in preset.roles}
    selected = allowed if role_ids is None else set(role_ids)
    if not selected or not selected.issubset(allowed):
        raise PresetSelectionError("preset_roles_invalid")
    return tuple(
        (role.label[locale], role.instructions) for role in preset.roles if role.id in selected
    )
