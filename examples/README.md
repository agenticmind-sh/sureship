# Examples

- [demo-dates](demo-dates): the project of the [three-minute demo](../docs/demo.md), a small
  order list whose dates show in UTC.
- [rules/demo-dates](rules/demo-dates/rules.md): a filled-in rule file for that project.
- [rules/web-shop](rules/web-shop/rules.md): a filled-in rule file for a made-up online shop
  with a database, payments and a brand.
- [rules/field-service](rules/field-service/rules.md): a filled-in rule file for a larger
  made-up product on the Program track: an API, a dashboard and a mobile app that old
  versions of stay in use, background jobs, and many companies in one database.
- [deploy.yml](deploy.yml): a deploy workflow that ships only a commit Sureship reviewed.

Print a rule-file example with `npx sureship rules template --example <name>`, and list them
with `--list`. An example is a starting point: rewrite every section for your project before
anyone confirms it.
