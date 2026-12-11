# mini-mail

A cut-down mail sim covering one of each pillar: stateful tools (subscribe, send_note, read_notes), a SessionStart hook and a blocking Stop hook, a `note.arrived` event that wakes an idle session, a progressive skill load and an async export task. It is the smallest sim that still exercises the whole engine, so start here with `rehearsal init my-sim mini-mail`.
