"""Tests of the example access rules, as a service would write them (labels only: this file is not collected)."""

import pytest

pytestmark = [pytest.mark.access("default", kind="deny")]


@pytest.mark.access("member_reads_own_invoices")
def test_member_reads_own() -> None: ...


@pytest.mark.access("member_reads_own_invoices", kind="deny")
def test_member_does_not_read_another_organization() -> None: ...


@pytest.mark.access("accountant_edits_draft_invoices")
def test_accountant_edits_draft() -> None: ...


@pytest.mark.access("issued_invoices_are_not_edited")
def test_issued_invoice_is_refused() -> None: ...
