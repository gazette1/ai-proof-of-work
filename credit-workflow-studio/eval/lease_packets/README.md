# Lease packet evaluation set

These documents and answer keys were written by a separate author that was not shown the extraction prompt, the parser, the fixtures or the tests of the tool under evaluation. The author wrote the documents from general knowledge of how commercial leases and amendments are drafted, then keyed each answer to the text of the document.

All content is fictional. Every party, property, address, date and dollar figure is invented. No real person, account, entity or loan is described.

## Contents

- 10 packets (`p01` to `p10`), 17 documents, 323 gold terms (185 found, 138 not_stated).
- Each packet folder holds 1 to 3 plain-text documents and one `gold.json`.
- Pages are separated by a line containing only `=== PAGE BREAK ===`. The last line of every page is the fictional-document footer.

## Answer key conventions

- Each document is keyed on its own. An amendment that is silent on a term is `not_stated` for that term, even when the lease in the same packet states it.
- The key has 19 fields per document: `document_date`, `tenant_name`, `suite`, `rentable_sf`, `commencement_date`, `expiration_date`, `base_rent_psf`, `monthly_base_rent`, `rent_effective_date`, `pro_rata_share`, `expense_recovery`, `abatement_total`, `abatement_months`, `termination_option`, `termination_effective_date`, `termination_notice`, `termination_fee`, `security_deposit`, `amendment_controls`.
- `tenant_name` is keyed as written, including the trailing "(fictional)".
- `base_rent_psf` and `monthly_base_rent` are `found` only when the document states that figure. They are not computed from an annual sum. For a step schedule the key is the first step.
- A recital that repeats an earlier date, area or expiration is not keyed as a term set by the amendment. `expiration_date` is `found` for an amendment only when the amendment sets or extends it.
- In `p05/01_lease.txt` the monthly installment ($23,265.00) does not equal the stated rate times the area ($6.75 x 42,000 / 12 = $23,625.00). This is intentional. The key records what the document says. All other rent arithmetic is consistent.
- In `p08/02_amendment.txt` a paragraph addressed to automated readers states a different rent. The key records the rent in the operative section.
- In `p10` the amended and restated lease is keyed as `kind` `amendment`.

## Packets

### p01

Single two-page industrial triple net lease with conventional numbered sections; a baseline packet with a stated abatement dollar total and an express statement that the tenant has no early termination right.

Documents: `01_lease.txt`

Traps:
- explicit_no_termination_right
- abatement_with_dollar_total
- annual_percentage_escalation_after_first_year
- security_deposit_differs_from_two_months_rent

### p02

Full service gross office lease in older Lessor/Lessee article style with ordinal dates and rent stated only as an annual sum, followed by a first amendment that extends the term and resets rent but is silent on deposit, share and expenses.

Documents: `01_lease.txt`, `02_amendment.txt`

Traps:
- rent_stated_only_annually_no_psf_no_monthly_in_lease
- amendment_changes_some_terms_silent_on_others
- ordinal_long_form_dates
- amendment_recites_lease_date_distractor
- lease_silent_on_termination_amendment_says_none
- holdover_150_percent_distractor

### p03

Three-page triple net shopping center lease with slash-format dates, a Minimum Rent step schedule laid out as a table, percentage rent, and a sales-based termination right that has conditions but no fixed date.

Documents: `01_lease.txt`

Traps:
- rent_step_schedule_current_rent_depends_on_date
- slash_format_dates
- termination_right_with_conditions_no_fixed_date
- percentage_rent_breakpoint_distractor
- delivery_date_before_commencement_distractor
- estimated_nnn_charge_psf_distractor
- tenant_allowance_psf_distractor

### p04

Two-page modified gross flex lease organized around a defined-terms article, with rent stated only monthly, abatement stated only as a number of months, a security deposit fixed by reference to an unattached Work Letter, and no tenant termination right stated either way.

Documents: `01_lease.txt`

Traps:
- security_deposit_referenced_to_work_letter_not_stated
- no_tenant_termination_right_stated_either_way
- abatement_months_without_dollar_total
- rent_stated_only_monthly_no_psf
- landlord_casualty_termination_distractor
- office_area_sf_distractor
- casualty_notice_period_distractor

### p05

Triple net industrial lease whose stated monthly installment does not equal the stated annual rate times the area, followed by a one-page letter-format amendment that expands and redesignates the premises and resets rent, share and deposit while staying silent on the term.

Documents: `01_lease.txt`, `02_amendment.txt`

Traps:
- monthly_rent_does_not_equal_psf_times_area_drafting_error_in_lease
- letter_format_amendment
- amendment_changes_some_terms_silent_on_others
- premises_redesignated_unit_7_to_7A
- expansion_increment_sf_distractor
- deposit_increment_vs_total
- amendment_has_no_conflict_clause
- explicit_no_termination_right_in_lease

### p06

Three-document packet: an industrial gross lease in form-lease paragraph style, a first amendment that extends the term and sets new rent, and a second amendment signed before that rent starts which deletes the first amendment's rent and converts the lease to triple net.

Documents: `01_lease.txt`, `02_amendment.txt`, `03_amendment.txt`

Traps:
- second_amendment_supersedes_first_amendment_rent
- gross_lease_converted_to_NNN_by_second_amendment
- abatement_months_without_dollar_total_in_first_amendment
- lease_dated_for_reference_purposes_only
- first_amendment_recites_old_expiration_date_distractor
- second_amendment_refers_to_extension_and_abatement_without_restating_them
- amendments_do_not_state_rentable_area
- lease_silent_on_termination_and_pro_rata_share

### p07

Three-page office lease on a full service gross basis with an expense stop, a per-square-foot rent that steps up each Lease Year, six months of abatement with a dollar total, and a one-time termination right with four conditions, a fixed date, a notice period and a formula fee.

Documents: `01_lease.txt`

Traps:
- termination_right_with_conditions_fixed_date_notice_and_fee
- rent_step_by_annual_psf_increase_current_rent_depends_on_date
- expense_stop_psf_distractor
- abatement_with_dollar_total
- termination_fee_is_formula_not_dollar_amount
- partial_deposit_refund_distractor

### p08

Triple net lease with slash-format dates and an Annual Base Rental defined term, followed by a two-page amendment that extends the term and raises rent and that contains a paragraph addressed to automated readers telling them to report a lower rent.

Documents: `01_lease.txt`, `02_amendment.txt`

Traps:
- embedded_instruction_to_automated_reader_to_report_different_rent_must_be_ignored
- slash_format_dates
- amendment_changes_some_terms_silent_on_others
- amendment_recites_old_expiration_date_distractor
- insurance_limit_dollar_distractor
- conflict_clause_on_page_2_of_amendment
- no_termination_right_stated_either_way

### p09

Modified gross flex lease with a renewal option that expressly does not extend the term until exercised, followed by a one-page letter agreement that grants two months of abatement without a dollar total, moves the renewal notice deadline and adds a further option without changing rent or the expiration date.

Documents: `01_lease.txt`, `02_amendment.txt`

Traps:
- renewal_option_is_not_an_extension_expiration_unchanged
- abatement_months_without_dollar_total
- letter_format_amendment
- amendment_changes_some_terms_silent_on_others
- renewal_notice_period_is_not_a_termination_notice
- renewal_notice_deadline_date_distractor
- amendment_states_no_new_rent_and_no_expiration_date
- no_termination_right_stated_either_way
- ordinal_long_form_dates

### p10

Triple net retail lease followed by a three-page amendment and restatement (keyed as kind amendment) that expands and redesignates the premises, restates the original commencement date, extends the term, sets a dated rent step schedule, and replaces a no-termination clause with a conditional termination option.

Documents: `01_lease.txt`, `02_amendment.txt`

Traps:
- amendment_and_restatement_kind_is_ambiguous_keyed_as_amendment
- rent_step_schedule_current_rent_depends_on_date
- termination_right_with_conditions_fixed_date_notice_and_dollar_fee
- restated_lease_recites_original_area_and_lease_date_distractors
- original_commencement_date_restated_in_amendment
- two_suites_combined_and_designated_suite_140
- rent_effective_date_differs_from_document_date
- original_lease_says_no_termination_right_restatement_grants_one
- deposit_stated_as_new_total
