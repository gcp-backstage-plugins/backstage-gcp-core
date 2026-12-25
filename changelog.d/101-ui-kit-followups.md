bump: feature

- `-react`: new `RequiredSelect` (a `Select` of `@backstage/ui` that stops its form while nothing is chosen) and
  `BreakableText` (breaks a long name or address after `.`, `@` or `-`) (#101).
- `-react`: `StatusChip` takes `wrap`; a label of more than 32 characters now wraps by default (#101).
- `-react`: `AuditLogTable` shows local date and time with its zone, and the UTC time under it, instead of the ISO string;
  `KpiTile` writes its figure smaller, above all on a phone; the error of `CsvExportButton` has its own background
  (#101).
- `templates/frontend-wiring.tsx` imports the style sheet of `@backstage/ui` (#101).
- `-react`: `KpiTile` with a `status` says it to a screen reader; `ShadowModeBadge` is a button that shows its
  explanation on a tap or a key press, instead of a tooltip only (#101).
