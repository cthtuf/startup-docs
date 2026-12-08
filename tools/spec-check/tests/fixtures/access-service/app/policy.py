"""Enforcement points of the example access rules (spec/example/access/)."""

from spec_check.runtime import access


@access("default")
def decide(subject: str, action: str, invoice: dict, organization: str) -> bool:
    """Deny unless a rule allows."""
    if subject == "accountant" and action == "edit" and invoice["state"] in ("issued", "paid"):
        return refuse_issued()
    if subject == "member" and action == "read":
        return can_read(invoice, organization)
    if subject == "accountant" and action == "edit":
        return can_edit(invoice, organization)
    return False


@access("member_reads_own_invoices")
def can_read(invoice: dict, organization: str) -> bool:
    return invoice["organization"] == organization


@access("accountant_edits_draft_invoices")
def can_edit(invoice: dict, organization: str) -> bool:
    return invoice["organization"] == organization and invoice["state"] == "draft"


@access("issued_invoices_are_not_edited")
def refuse_issued() -> bool:
    return False
