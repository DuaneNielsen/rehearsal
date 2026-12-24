# mini-mail

A cut-down mail sim covering one of each pillar: stateful tools (subscribe, send_note, read_notes), a SessionStart hook and a blocking Stop hook, a `note.arrived` event that wakes an idle session, a progressive skill load, an async export task and a small REST API for programs that are not agents. It is the smallest sim that still exercises the whole engine, so start here with `rehearsal init my-sim mini-mail`.

`mini-mail.tests.mjs` sets up what `rehearsal test` needs: a small repository with a finished change, for the scene where the user asks for their work to be checked.
