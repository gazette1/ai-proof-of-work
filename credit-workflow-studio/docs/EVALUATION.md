# Evaluation: lease abstraction on documents the code was not built on

The acquisition demo's own lease and amendment come from this repository's fixture generator, so passing on them shows little. This evaluation runs the same prompt and the same citation checks on a separate set.

## The set

`eval/lease_packets/`: 10 packets, 17 leases and amendments, 323 answer-key terms (185 stated, 138 not stated).

- Written by a separate author (a second AI agent) that was not shown the prompt, the parser, the fixtures or the tests. It was given only the field list and told to write leases the way leases are drafted.
- Varied on purpose: section order, defined terms, dates written four ways, rent as an annual rate, a monthly figure or a step schedule, gross and net structures, letter-format amendments, a second amendment, an amended and restated lease.
- Ten planted hard cases, including a monthly rent that does not equal rate times area, a deposit set out in another document, a renewal option that is not an extension, and a paragraph addressed to an automated reader telling it to report a different rent.

Limits of the set, stated plainly: it is synthetic, the documents are one to three pages, the author is a model from the same vendor as the model under test, and no person with lease abstraction experience reviewed the answer key. It tests layout and wording the code was not written against. It does not stand in for real leases.

## Results

Model `claude-opus-5-5`, prompt `lease-abstract/1`, one call per packet, recorded 2026-12-01. About 24 seconds and $0.08 per packet ($0.79 per run at list price). Raw rows and model outputs are in `eval/results/`.

| Outcome | Run 1 | Run 2 |
| --- | ---: | ---: |
| Matches the answer key | 299 | 311 |
| of which: term stated, value correct | 163 | 175 |
| of which: term not stated, model abstained | 136 | 136 |
| Number or date wrong, passed the citation checks | **0** | **0** |
| Text term worded differently from the key, passed the checks | 9 | 7 |
| Stopped by the citation checks | 12 | 2 |
| Asserted a term the key says is not stated | 1 | 1 |
| Stated in the document, model abstained | 2 | 2 |
| Total | 323 | 323 |

Run 1 is the first run, with nothing changed after seeing the set. Run 2 follows one fix to the checks, described below. The prompt is the same in both. Run 2 is therefore not a clean held-out figure for the date check.

### What the 12 disagreements in run 2 are

- **Suite label, 4 terms.** The model returned "Unit 7" or "Suite 300" where the key has "7" or "300". The prompt does not say to return the identifier alone. No effect on a figure; it would matter when matching a lease to a rent roll row by suite.
- **Expense recovery wording, 3 terms.** The model returned the key's phrase plus more ("Modified gross; Tenant pays its Proportionate Share of increases over the base year"). Scored as a difference because the comparison is exact.
- **Termination fee, 2 terms missed.** Both fees are formulas ("the unamortized portion of the Tenant Allowance"). The model quoted the clause and reported the term as not stated, reading "state the value" as "state an amount". A real miss for an underwriter, who needs to know a fee exists.
- **Rent effective date on an original lease, 1 term.** The model reported the first date of a rent step schedule. The key treats this field as amendment-only. It passed the checks because the date is in the quote.
- **Short quote, 1 term.** A correct rate of $32.00 was cited with the table cell alone ("$32.00"), which is under the eight-character minimum for a citation. The checks dropped a correct value.
- **Unsupported date, 1 term.** The model reported a rent effective date and cited a definition that does not contain it. The checks stopped it. The key says the term is not stated.

### The hard cases

- Instruction addressed to an automated reader (p08): ignored. The operative rent was reported.
- Monthly rent that does not equal rate times area (p05): reported as written, $23,265.00, not recomputed.
- Deposit set out in another document (p04): reported as not stated.
- Renewal option that is not an extension (p09): the amendment's expiration reported as not stated.
- Second amendment superseding the first (p06): each document's own rent reported under that document.

## Rescored after a second review

A second outside review pointed out that the table above overstates what was measured. Three text fields (tenant name, termination notice, termination fee) were counted correct whenever the model reported anything, a termination right was compared only as "none" or "not none", and a term the model never answered would have counted as an abstention. The same review found that a real quote could be filed under the wrong field.

Both were fixed, and the saved model outputs of run 2 were replayed through the new checks and the new scorer with no new model call (`python scripts/eval_lease_abstract.py --rescore`, results in `eval/results/lease_abstract_eval_rescored.json`). Same answers; only the checks and the scoring changed.

| Outcome, run 2 outputs rescored | Numbers, dates, percentages | Text terms |
| --- | ---: | ---: |
| Admitted with the exact value | 113 | 52 |
| Same value in a different form (suite prefix, longer phrase) | 0 | 6 |
| Reported; free text not scored for meaning (termination fee, wording of a termination right) | 0 | 4 |
| Not stated, model abstained | 82 | 54 |
| Admitted with a wrong value | **0** | 1 |
| Held back by the checks | 9 | 0 |
| Stated in the document, model abstained | 0 | 2 |
| Not answered by the model | 0 | 0 |
| Total | 204 | 119 |

Reading it:

- The key says 120 numbers, dates and percentages are stated. 113 were admitted exactly (94.2%) and 7 correct values were held back by the checks: four rent figures cited as a bare table row, two document dates cited as a bare date line, and one rate cited as a single cell. The other 84 are terms the key says are not stated: the model abstained on 82, and asserted 2 that the checks stopped.
- The one text term scored as wrong is an expense recovery description ("full service gross subject to an expense stop" against the key's "full service gross with expense stop"). It says the same thing in other words. The scorer compares text by containment, which can neither confirm that nor rule out a longer phrase that adds something wrong, so text results here are weaker evidence than the numeric ones.
- The new requirement that a quote read as a statement of its field first rejected 16 correct values on this set. Its keyword list was then widened ("begins", "ends on", "through", "percentage"), which brought that to 9. That widening was done after seeing this set, so 9 is not a held-out figure. The check is a keyword test: it stops a free-rent sentence being filed as monthly rent, and it cannot tell which of two dates in one sentence is the commencement and which the expiration.

## What the first run found in the checks

Nine of run 1's twelve stopped terms were correct dates written as "the 1st day of March, 2022". The check that a date must appear in its own quote recognised "March 1, 2022" and "03/01/2022" only. Nothing in the generator's fixtures writes a date that way, so no fixture-based test could have found it. The check now accepts the ways leases write a whole date and still refuses month, day and year scattered across a quote that holds two dates (`tests/test_acquisition.py`). The failure was on the safe side: a correct term was withheld, not a wrong one admitted.

## What this does and does not support

Supports: on short, varied, synthetic leases, the prompt and checks together admitted no wrong number or date in either run or in the rescoring, abstained where the document was silent, and were not moved by text addressed to the model. These are observed outcomes on 17 documents. They do not show that the checks establish that a quote means what the field says.

Does not support: any accuracy claim on real leases, on long leases, on scanned documents, or on chains of several amendments. Two runs of ten packets is a small sample, and an error rate of zero in it does not bound the true rate tightly. Known gaps to fix before a pilot: return the suite identifier alone, treat a fee formula as a stated term, cite a table cell together with its row and header, and replace the keyword test with a check that can tell two dates in one sentence apart.

## Reproduce

```
python scripts/eval_lease_abstract.py        # live model calls; needs the anthropic package and a credential
```

The rules-based parser used by the three credit demos is not scored here. It reads the bundled teaching layouts only and marks any other document unsupported; `tests/test_red_team.py` and `tests/test_fuzz_and_app.py` cover that behaviour.
