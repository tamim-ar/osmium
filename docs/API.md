# OSMIUM API Overview (`http://127.0.0.1:4000`)

All API endpoints and error envelopes are preserved for full backward compatibility.

## Route Groups

- **Health**: `GET /health`, `GET /health/ping`
- **Settings**: `GET /settings`, `PATCH /settings`, `POST /settings/reset`, `POST /settings/factory-reset` (requires `confirmationText: "RESET OSMIUM"`)
- **Secrets**: `GET /secrets`, `PUT /secrets/:name`, `DELETE /secrets/:name`
- **Database Admin**: `GET /database/status`, `GET /database/integrity`, `GET /database/backups`, `POST /database/backups`, `POST /database/backups/restore`, `GET /database/export`, `POST /database/import` (exports `osmium-backup-<timestamp>.json`)
- **Projects**: `/projects/*`
- **Repositories & Sync**: `/repositories/*`
- **GitHub**: `/integrations/github/*` (OAuth Device Flow, PAT connect, disconnect, repos, branches, commits, PRs, issues, contributors)
- **Devices**: `/devices/*`
- **QA Management**: `/qa/requirements`, `/qa/test-cases`, `/qa/test-plans`, `/qa/test-suites`, `/qa/runs`, `/qa/traceability`, `/qa/reports`
- **Defects**: `/defects/*`
- **Environments & Monitoring**: `/environments/*`
- **Attachments**: `/attachments/*`
- **Automation Jobs**: `/jobs/*`
- **API Testing**: `/api-testing/*`
- **AI (Groq)**: `/ai/*`
- **Activity & Notifications**: `/activity`, `/notifications/*`
