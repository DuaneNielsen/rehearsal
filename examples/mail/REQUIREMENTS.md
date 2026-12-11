# Agent mail requirements

21 requirements: 21 holds, 0 broken, 0 untested, 0 unimplemented.

| requirement | state | implemented by | tested in |
| --- | --- | --- | --- |
| ROLE-INBOX | holds | 3 | 1 scenes |
| START-LINE | holds | 1 | 2 scenes |
| START-HINT | holds | 1 | 1 scenes |
| ENV-ROLE | holds | 1 | 1 scenes |
| QUIET-STOP | holds | 1 | 3 scenes |
| ONE-LINE | holds | 3 | 10 scenes |
| NOTIFY-ONCE | holds | 3 | 16 scenes |
| LIST-LIGHT | holds | 2 | 7 scenes |
| PAGE-CAP | holds | 2 | 7 scenes |
| READ-MARKS | holds | 2 | 2 scenes |
| BIG-SPILL | holds | 1 | 1 scenes |
| SPILL-COLLISION | holds | 1 | 1 scenes |
| ATT-SCHEMA | holds | 4 | 2 scenes |
| SEARCH-BOX | holds | 1 | 2 scenes |
| THREAD | holds | 1 | 1 scenes |
| ARCHIVE | holds | 1 | 1 scenes |
| UNSUBSCRIBE | holds | 1 | 1 scenes |
| ADDR-FORMAT | holds | 2 | 1 scenes |
| LIST-INBOXES | holds | 1 | 1 scenes |
| MULTI-SUB | holds | 3 | 1 scenes |
| EVENT-WAKE | holds | 1 | 1 scenes |

## ROLE-INBOX

An inbox belongs to a role. A new session that takes the role sees the mail the last session left.

Status: **holds**

### Implemented by

- tool list_inboxes
- tool subscribe
- hook SessionStart

### Tested by

| scene | check | result |
| --- | --- | --- |
| Handover to a new session | The new session is told about both mails | pass |

## START-LINE

At session start an agent with a role gets one line: the role, the inbox counts and the two tools that read mail.

Status: **holds**

### Implemented by

- hook SessionStart

### Tested by

| scene | check | result |
| --- | --- | --- |
| The role comes from AGENT_MAIL_INBOX | The start line names the role, the counts and the two read tools | pass |
| A session starts on 3002 mails | Session start reports the two overnight mails | pass |

## START-HINT

With no role, session start tells the agent in one line how to take one.

Status: **holds**

### Implemented by

- hook SessionStart

### Tested by

| scene | check | result |
| --- | --- | --- |
| An agent takes the VIEWER role | With no role, session start says how to take one | pass |

## ENV-ROLE

When AGENT_MAIL_INBOX is set in the environment, session start subscribes the agent to that mailbox (or comma-separated mailboxes). No prompt is needed.

Status: **holds**

### Implemented by

- hook SessionStart

### Tested by

| scene | check | result |
| --- | --- | --- |
| The role comes from AGENT_MAIL_INBOX | Session start subscribed the agent from AGENT_MAIL_INBOX | pass |

## QUIET-STOP

At stop the agent is told the inbox counts only when something is new.

Status: **holds**

### Implemented by

- hook Stop

### Tested by

| scene | check | result |
| --- | --- | --- |
| An agent takes the VIEWER role | Stop prints nothing when nothing is new | pass |
| Mail arrives while the agent works | Stop tells the agent when a mail is new | pass |
| The role comes from AGENT_MAIL_INBOX | Stop prints nothing when nothing is new | pass |

## ONE-LINE

A notification is one line.

Status: **holds**

### Implemented by

- hook SessionStart
- hook Stop
- event mail.arrived

### Tested by

| scene | check | result |
| --- | --- | --- |
| An agent takes the VIEWER role | a hook prints at most one line | pass |
| Mail arrives while the agent works | a hook prints at most one line | pass |
| Another attachment with the same name auto-renames | a hook prints at most one line | pass |
| Handover to a new session | a hook prints at most one line | pass |
| The role comes from AGENT_MAIL_INBOX | a hook prints at most one line | pass |
| An agent uses an email-style address | a hook prints at most one line | pass |
| An agent lists inboxes and connects to one | a hook prints at most one line | pass |
| Switch to two mailboxes in the same session | a hook prints at most one line | pass |
| An agent registers a schema and sends a validated attachment | a hook prints at most one line | pass |
| A session starts on 3002 mails | a hook prints at most one line | pass |

## NOTIFY-ONCE

An agent is told about a message once.

Status: **holds**

### Implemented by

- tool inbox_status
- hook SessionStart
- hook Stop

### Tested by

| scene | check | result |
| --- | --- | --- |
| An agent takes the VIEWER role | no message is reported as new twice | pass |
| Mail arrives while the agent works | no message is reported as new twice | pass |
| The agent downloads the whole attachment | no message is reported as new twice | pass |
| Another attachment with the same name auto-renames | no message is reported as new twice | pass |
| The agent checks the attachment schema, queries the file, and replies | no message is reported as new twice | pass |
| The agent checks the attachment schema, queries the file, and replies | The second stop is silent | pass |
| The agent searches the mailbox with filters | no message is reported as new twice | pass |
| The agent ignores the notice | no message is reported as new twice | pass |
| The agent ignores the notice | The agent is not told again about the unread mail | pass |
| The agent archives mail and unsubscribes | no message is reported as new twice | pass |
| Handover to a new session | no message is reported as new twice | pass |
| The role comes from AGENT_MAIL_INBOX | no message is reported as new twice | pass |
| An agent uses an email-style address | no message is reported as new twice | pass |
| An agent lists inboxes and connects to one | no message is reported as new twice | pass |
| Switch to two mailboxes in the same session | no message is reported as new twice | pass |
| Defer the notice and stop again | no message is reported as new twice | pass |
| Defer the notice and stop again | Second Stop hook is silent and lets the agent finish | pass |
| An agent registers a schema and sends a validated attachment | no message is reported as new twice | pass |
| A session starts on 3002 mails | no message is reported as new twice | pass |

## LIST-LIGHT

A list returns id, from, subject, date and state. It never returns a body.

Status: **holds**

### Implemented by

- tool read_box
- tool search_box

### Tested by

| scene | check | result |
| --- | --- | --- |
| The agent opens the mail | list rows carry only the five light fields | pass |
| The agent checks the attachment schema, queries the file, and replies | list rows carry only the five light fields | pass |
| The agent searches the mailbox with filters | list rows carry only the five light fields | pass |
| Handover to a new session | list rows carry only the five light fields | pass |
| An agent uses an email-style address | list rows carry only the five light fields | pass |
| An agent lists inboxes and connects to one | list rows carry only the five light fields | pass |
| A session starts on 3002 mails | list rows carry only the five light fields | pass |

## PAGE-CAP

A list returns at most 50 rows.

Status: **holds**

### Implemented by

- tool read_box
- tool search_box

### Tested by

| scene | check | result |
| --- | --- | --- |
| The agent opens the mail | no list is longer than 50 rows | pass |
| The agent checks the attachment schema, queries the file, and replies | no list is longer than 50 rows | pass |
| The agent searches the mailbox with filters | no list is longer than 50 rows | pass |
| Handover to a new session | no list is longer than 50 rows | pass |
| An agent uses an email-style address | no list is longer than 50 rows | pass |
| An agent lists inboxes and connects to one | no list is longer than 50 rows | pass |
| A session starts on 3002 mails | no list is longer than 50 rows | pass |
| A session starts on 3002 mails | A request for 500 rows returns 50 | pass |

## READ-MARKS

Opening a mail marks it read. Listing a box does not.

Status: **holds**

### Implemented by

- tool read_box
- tool read_mail

### Tested by

| scene | check | result |
| --- | --- | --- |
| The agent opens the mail | Listing leaves the mail unread | pass |
| The agent opens the mail | Opening marks the mail read | pass |
| Handover to a new session | Listing leaves both mails unread | pass |

## BIG-SPILL

Downloading an attachment has no size limit: it runs as an async MCP Task and writes to a spill file, returning only the file path and byte size so chat stays compact.

Status: **holds**

### Implemented by

- tool download_attachment

### Tested by

| scene | check | result |
| --- | --- | --- |
| The agent downloads the whole attachment | Download starts as an async MCP Task without a size refusal | pass |
| The agent downloads the whole attachment | Task finishes with a spill file path and byte size, keeping chat compact | pass |

## SPILL-COLLISION

When downloading an attachment whose filename already exists, the server picks a non-colliding filename (e.g. trace-summary-2.json) instead of overwriting.

Status: **holds**

### Implemented by

- tool download_attachment

### Tested by

| scene | check | result |
| --- | --- | --- |
| Another attachment with the same name auto-renames | Filename collision auto-renames to trace-summary-2.json | pass |
| Another attachment with the same name auto-renames | Both spill files coexist without overwriting | pass |

## ATT-SCHEMA

The mail server hosts a JSON attachment schema registry (register_schema, get_schema); attachments tagged with a schema are validated on send_mail and carry their schema name in metadata.

Status: **holds**

### Implemented by

- tool read_mail
- tool register_schema
- tool get_schema
- tool download_attachment

### Tested by

| scene | check | result |
| --- | --- | --- |
| The agent checks the attachment schema, queries the file, and replies | get_schema returns the registered JSON Schema for the attachment type | pass |
| An agent registers a schema and sends a validated attachment | Schema is registered on the mail server | pass |
| An agent registers a schema and sends a validated attachment | Attachment violating its registered schema is rejected on send | pass |
| An agent registers a schema and sends a validated attachment | Valid attachment passes schema validation and is delivered | pass |

## SEARCH-BOX

search_box filters a mailbox (inbox, sent, archive) by query/fields, sender (from), unread_only, has_attachments, and attachment schema.

Status: **holds**

### Implemented by

- tool search_box

### Tested by

| scene | check | result |
| --- | --- | --- |
| The agent checks the attachment schema, queries the file, and replies | search_box finds the reply in the sent box | pass |
| The agent searches the mailbox with filters | search_box filters by sender, has_attachments, and attachment schema | pass |

## THREAD

A reply stays in the thread of the mail it answers.

Status: **holds**

### Implemented by

- tool send_mail

### Tested by

| scene | check | result |
| --- | --- | --- |
| The agent checks the attachment schema, queries the file, and replies | The reply stays in the thread | pass |

## ARCHIVE

Archiving moves mail out of the inbox.

Status: **holds**

### Implemented by

- tool archive_mail

### Tested by

| scene | check | result |
| --- | --- | --- |
| The agent archives mail and unsubscribes | Archived mail leaves the inbox | pass |

## UNSUBSCRIBE

After unsubscribe, the hooks print nothing for that agent, even when mail arrives.

Status: **holds**

### Implemented by

- tool unsubscribe

### Tested by

| scene | check | result |
| --- | --- | --- |
| The agent archives mail and unsubscribes | The Stop hook prints nothing although a mail is new | pass |

## ADDR-FORMAT

A mailbox address accepts either a short role name or an email-style name@domain address (normalized case-insensitively) and rejects blank or whitespace addresses.

Status: **holds**

### Implemented by

- tool subscribe
- tool send_mail

### Tested by

| scene | check | result |
| --- | --- | --- |
| An agent uses an email-style address | Addresses with whitespace are refused | pass |
| An agent uses an email-style address | Email-style name@domain address is accepted and normalized | pass |
| An agent uses an email-style address | Mail sent to name@domain lands in that inbox | pass |

## LIST-INBOXES

An agent can list available mailboxes with their counts and connect or switch to one in the same session.

Status: **holds**

### Implemented by

- tool list_inboxes

### Tested by

| scene | check | result |
| --- | --- | --- |
| An agent lists inboxes and connects to one | list_inboxes returns known mailboxes with counts | pass |
| An agent lists inboxes and connects to one | Agent connects to the chosen mailbox in the same session | pass |

## MULTI-SUB

An agent can subscribe to multiple mailboxes at once in the same session; hooks report new mail across all subscribed mailboxes on one line.

Status: **holds**

### Implemented by

- tool subscribe
- hook SessionStart
- hook Stop

### Tested by

| scene | check | result |
| --- | --- | --- |
| Switch to two mailboxes in the same session | Session switches to both mailboxes at once | pass |
| Switch to two mailboxes in the same session | list_inboxes shows both new mailboxes connected and VIEWER disconnected | pass |
| Switch to two mailboxes in the same session | First Stop hook blocks and reports new mail on OPS-SYSADMIN on one line | pass |

## EVENT-WAKE

When mail arrives while an agent is idle, the server pushes a mail.arrived MCP Event to wake the agent without needing a Stop hook.

Status: **holds**

### Implemented by

- event mail.arrived

### Tested by

| scene | check | result |
| --- | --- | --- |
| Mail arrives while the agent is idle (MCP Event) | MCP Event wakes the idle agent with a one-line notice | pass |

## Gaps (0)

- none
