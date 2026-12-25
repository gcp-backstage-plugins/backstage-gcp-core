bump: feature

- `-react`: new `RequiredSelect` (a `Select` of `@backstage/ui` that stops its form while nothing is chosen) and
  `BreakableText` (breaks a long name or address after `.`, `@` or `-`) (#101).
- `-react`: `StatusChip` takes `wrap`; a label of more than 32 characters now wraps by default (#101).
- `-react`: `AuditLogTable` shows local date and time, the UTC instant in the tooltip, instead of the ISO string;
  `KpiTile` writes its figure smaller, above all on a phone; the error of `CsvExportButton` has its own background
  (#101).
- `templates/frontend-wiring.tsx` imports the style sheet of `@backstage/ui` (#101).
