# Translation glossary — rules

Rules for UI, agent, A2UI, email and help dictionaries in the languages a product supports.
The locale contract (who takes the language from where, resolution order) is in
[`ecosystem/v1/11-i18n-and-user-settings.md`](../ecosystem/v1/11-i18n-and-user-settings.md).

The template sets the **rules**. A company fork extends this file with its own tables: product names,
domain terms, market exceptions. Brand and domain terms are not written into the template. A fork writes
its tables in its own working language.

## Source of truth

- The fork sets the product's base language (the language the source dictionaries are written in). Other
  languages are translations made with this glossary and reviewed.
- In every repository with dictionaries, CI checks key parity: if a key is missing in at least one
  language, the build fails.
- A fork puts only the keys that differ into `config/messages/{locale}.json`; the loader deep-merges them
  over the upstream dictionary.

## Not translated

| Category | Rule |
|---|---|
| Product and company names | as in the product identity; a localized spelling, if any, is set by the fork |
| Designations and titles of regulatory documents, standards, regulations | in the original, in the script they were published in |
| Titles of corpus documents and "[title, clause]" references | in the original |
| Codes of plans, features, privileges, errors, intents | as in code |
| Identifiers and technical values (`org_id`, MIME, extension URIs) | as is |
| Currency | the currency code does not change; amount format follows the locale |
| Logs | always in English, regardless of locale |

## Platform terms

The table is filled in by the fork: rows are terms the user sees in the interface, columns are the
supported languages. The minimal set any product on the platform needs:

| Term | Why pin it down |
|---|---|
| organization | the payer and the access boundary; not to be confused with "company" in legal details |
| project | groups chats and documents |
| agent | performs a skill; not a "bot" in the interface |
| plan (pricing) | a commercial offer; not a "plan" in the sense of an implementation plan |
| quota (tokens) | unit of consumption |
| conversation files | ephemeral attachments shelf |
| organization / project documents | long-term shelves |
| calculation, report | an agent's result |

## Tone and form

- The form of address is chosen once per language and recorded in the fork's table (for example, formal
  or informal). Emails about money are more formal than the interface, if the language distinguishes this.
- Buttons use the verb form the language's norms prescribe for commands.
- A UI string is no longer than the source if the meaning survives: a translation must not break the
  layout in languages with long words.
- Errors are translated by their stable `code`, not by the text of the source message.

## How to add a language

1. Add the BCP-47 tag to the SDK's list of supported locales (this is data, not a type).
2. Add a column to the fork's tables in this file.
3. Add dictionaries in every repository that has them; key parity is green.
4. Translate agent cards (`i18n` in `showcase/v1` and `routing/v1`) per agent, in separate PRs.
