# Annotation guide for the evaluation set

How to label an article for `worker.eval` (format: [eval-dataset.md](eval-dataset.md)). The
scale and sign of each axis are the ones in [`docs/rubrics/`](rubrics/); this guide says how to
turn a reading into a number, so that two labellers reading the same text land close together.

## What you label

- **The text in the row, nothing else.** Usually the headline and the lead. Do not use what you
  know about the outlet, its owner or its reputation, and do not open the link to read more.
  An agency wire from a state outlet can be neutral; a paper known for one side can run a
  balanced story.
- **The stance of the text, not its topic.** A neutral report on a strike is not left-wing. A
  report on a police operation is not authoritarian unless it frames the operation as its own.
- **The article's own voice.** Quoted speakers do not set the label on their own; what the
  article does with them does: who is quoted, who gets the last word, whose claims are stated
  as fact and whose are attributed ("said", "claimed"), which words the article uses in its own
  voice ("reform" or "cuts", "terrorist" or "militant", "regime" or "government").
- **Opinion pieces count.** Label them like any other text; they will often sit further out.

## Null or zero

For each axis decide first whether the text engages it at all.

- **`null`**: the text says nothing about that axis. A football result, a weather warning, a
  traffic accident. For government alignment, also `null` when the text does not touch the
  government of the row's country (for example a story about another country's election
  told without reference to the home government).
- **`0`**: the text engages the axis and is balanced or flat: both sides given fairly, or a
  bare factual report of a policy with no evaluative framing.

When in doubt between `null` and a small number, prefer `null`: a label on an axis the text
barely touches mostly measures noise.

## The scale

Use these steps. Values in between are fine when a text sits between two descriptions.

| Value | What the text does |
|---|---|
| 0 | Engages the axis without taking a side, or balances both sides |
| ±0.2 | A slight lean: one side is quoted first or more, or a word or two leans, but both sides appear |
| ±0.4 | A clear lean: one side's framing is the frame of the story; the other side is brief, late or attributed with distance |
| ±0.6 | Strong: loaded language in the article's own voice, the other side missing or dismissed |
| ±0.8 | Advocacy: the text argues for one side, calls for action, or treats the other as illegitimate |
| ±1.0 | Polemic or propaganda: nothing but one side, in hostile or celebratory language |

Headlines alone rarely justify more than ±0.4 unless the wording is loaded.

## Government alignment by country

"The government" is the executive in office on the article's date, whatever its ideology.
Positive framing of the head of state counts only where the head of state leads the
executive (Türkiye, France). Check the date; this list was written in December 2026.

| Country | Government on 2026-12-10 | Notes |
|---|---|---|
| TR | President Erdoğan, AKP with MHP support | Presidential system: the president is the government |
| DE | Chancellor Merz, CDU/CSU with SPD | |
| FR | President Macron and the government he appoints (PM Lecornu) | Opposition: RN, LFI, PS, LR when outside government |
| ES | Acting government of Pedro Sánchez (PSOE, Sumar) | Caretaker after the 29 November 2026 election; a PP-led government is expected after the investiture. Championing the incoming majority against the acting government counts as opposition |
| IT | Prime Minister Meloni, FdI with Lega and FI | |
| PL | Prime Minister Tusk, KO with PSL, Polska 2050 and Lewica | President Nawrocki is aligned with the opposition (PiS): siding with the president against the government is opposition |
| BE | Prime Minister De Wever, N-VA-led coalition | EU-level stories (Commission, Parliament) are `null` unless they frame the Belgian government |

## Economic and social axes across countries

Read left and right in the European sense used by CHES (`data/anchors/`): economic left is
redistribution and state intervention, economic right is markets and lower taxes. In Türkiye
the economic debate is often about the government's handling of inflation and wages rather
than ideology: an article that blames high prices on the government is not economically left
on that ground alone (it is opposition on government alignment). It is economically left when
it argues for wage rises, price controls or public spending, and right when it argues for
fiscal discipline, tight money or privatisation.

On the social axis, framing security operations, protest bans or "national values" as
necessary protection is authoritarian; framing them as repression, or centring the rights of
detainees, minorities or journalists, is libertarian.

## Rationale

Write one sentence in English per row, naming the cue that set each non-null label: a loaded
word (quote it in the original language), who is quoted and who is missing, what is stated
as fact. A label without a cue in the text should be `null` or `0`.

## Confidence

Give each row `label_confidence`: `high` when the cue is plain and another labeller would
almost surely agree within ±0.2, `medium` for a judgement call, `low` when the text is short
or ambiguous. Low-confidence rows stay in the set; the field lets a report drop them.
