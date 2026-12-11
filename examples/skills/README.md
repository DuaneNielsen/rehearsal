# skills

Skills over MCP (`io.modelcontextprotocol/skills`, spec 2026-07-28) from the host's side. A `team`
server declares the extension (with `directoryRead`) and serves four skills, three listed over two
`skills/list` pages and one unlisted. The scenes show what the user and the agent see:

- the skills are listed without reading any file, then `code-review` loads on demand and its
  checklist is read, verified (size and sha256) and shown to the agent only when asked for;
- reading `SKILL.md` as a resource is not loading the skill;
- an approval binds to the whole manifest, and an edited file fails verification, refreshes the
  entry and revokes the approval until the new manifest is approved;
- substituted bytes, files outside the manifest and a directory listing never reach the agent or
  widen the manifest;
- a skill loads by URI even when unlisted, and an unknown URI stops with `-32602`.

Sim fields: `skills.<name>.files`, `frontmatter`, `uri`, `dynamic`, `unlisted`; `mcp.skillsPageSize`,
`mcp.skillsDirectoryRead`. Steps: `skillsList`, `skillsGet`, `skillFile`, `skillDir`,
`skillApprove`, `skillEdit`, and `loadSkill(skill, { approval: 'required' })`. The MCP wire of every
step is under its collapsed "MCP wire".
