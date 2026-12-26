bump: fix

- `-react`: `AuditLogTable` no longer breaks the page ("Cannot change the id of an item") when its entries change in
  place: a filter, a sort, a page, a refresh. A row has the id of its entry (#147).
- `-react`: `PeriodSelector` and `ProjectPicker` show an option given twice once (#147).
