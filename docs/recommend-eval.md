# Citation eval — agentic `/recommend` (R14 phase 4, step 3)

`npm run eval:recommend` against a store holding the sim export: for the 2 machines with the most
breakdowns in each of 3 scenarios, plus one machine that isn't in the store, the service answers
(cache bypassed); then
- every citation must be an id a tool returned in that request (the server enforces it);
- a judge model scores each answer against the items it **cites** only (0–1);
- the unknown machine must get an abstention.

Gates: `tests/evals/fixtures/recommend-gates.json`. Reports: `docs/recommend-eval.json` (the run the
gates come from), `docs/recommend-eval-haiku-judge.json` (the same code judged by claude-haiku-4-5).

## Runs (2026-12-01, claude-haiku-5-5 answering)

| run | judge | answered | citations valid | mean / min faithfulness | unknown machine | what it showed |
|---|---|---|---|---|---|---|
| 1 | haiku-4-5 | 6/6 | 1.0 | 0.72 / 0.50 | abstained | 3 answers cut off at max_tokens and accepted; one ended inside a citation the check skipped |
| 2 | haiku-4-5 | 6/6 | 1.0 | 0.94 / 0.65 | **answered** | truncation fixed; the unknown machine got an answer from other machines' events |
| 3 | haiku-4-5 | 6/6 | 1.0 | 0.79 / 0.35 | abstained | the 0.35 was a judge error: it read a recovery's stored cycle as the breakdown cycle |
| 4 | haiku-4-5 | 6/6 | 1.0 | 0.80 / 0.65 | abstained | hand check: 5 of 6 answers fully faithful; the judge misread 3 of them |
| 5 | **sonnet-5-5** | 6/6 | 1.0 | **0.88 / 0.55** | abstained | five answers 0.90–0.96 with no violations, matching hand checks; gates set here |

## What changed because of it
- **Cut-off answers are rejected** (stop_reason `max_tokens`): one rewrite asking for a shorter
  answer, then a fixed abstention. A citation opened and never closed counts as a bad citation.
- **No history, no answer**: the server abstains when no returned event is about the failed machine
  itself; other machines' history is not evidence for this one.
- **Event cycles are labelled** `recorded_at_cycle`: a recovery or reroute is recorded when work moved
  again, while its text names the breakdown cycle. Both the model and the judge are told.
- **Prompt**: under 150 words; a count, range or list cites every event it covers; no crediting
  simulated actions to people.
- **Judge**: claude-sonnet-5-5 (claude-haiku-4-5 miscounted correct arithmetic and ignored the notes
  in its context). Its context explains group citations (a sample run stands for its group), event
  cycles, the failure being asked about (input, not a source), and that a suggested action is judged
  by whether the evidence supports it.
- **Model replies are read block by block** (`src/lib/messageText.ts`): a reply that reasons first
  has no text in its first block.

## Limits
Six cases is a small sample, and both the answering model and the judge vary between runs (the same
machine scored 1.00 and 0.35 under the Haiku judge). The faithfulness gates have wide margins for that
reason; the server-side checks (citation validity, abstentions) are deterministic and gated strictly.
