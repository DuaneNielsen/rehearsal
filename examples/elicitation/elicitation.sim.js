// A Rehearsal simulation. Read it with "npx github:DuaneNielsen/rehearsal show <this file>"; every command: "... help".
// Elicitation — MCP elicitation (spec 2026-07-28), modelled as a mid-call question to the user.
//   A tool call returns input_required carrying an elicitation/create request; the client shows the
//   form (or the URL and its host), the user answers accept / decline / cancel, and the retried call
//   finishes. The user sees the form; the agent sees only the tool's final result, never a secret.
const { start, user, say, stop, elicit, expect } = AgentSim.steps;
const scene = AgentSim.scene;

const deployForm = {
  message: 'Which environment should I deploy to?',
  requestedSchema: {
    type: 'object',
    properties: {
      env: { type: 'string', enum: ['staging', 'prod'], title: 'Environment' },
      notify: { type: 'boolean', title: 'Notify the team' },
    },
    required: ['env'],
  },
};
const loginUrl = { mode: 'url', url: 'https://idp.example.com/authorize?state=abc', message: 'Sign in to the deploy provider.' };

AgentSim.define({
  name: 'Elicitation',
  server: 'deploy',
  harness: 'claude-code',
  requirements: {
    'ELIC-FORM': 'Form mode asks the user a flat question mid-call and the answer reaches the tool.',
    'ELIC-URL': 'URL mode sends sensitive input out of band; the agent never sees it.',
    'ELIC-DECLINE': 'A declined or cancelled elicitation ends the call without content.',
    'ELIC-SECRET': 'Form mode is never used to collect a secret.',
  },
  worlds: { 'Nothing deployed yet': () => ({ deployed: [], linked: false }) },
  tools: {
    deploy: {
      implements: ['ELIC-FORM', 'ELIC-URL', 'ELIC-DECLINE', 'ELIC-SECRET'],
      doc: 'Deploys; asks the user for the environment.',
      example: {},
      run(s, a, ctx) {
        const e = ctx.elicitation;
        if (!e || e.action !== 'accept') return { deployed: false, reason: e ? e.action : 'no answer' };
        if (e.content && e.content.env) s.deployed.push(e.content.env);
        if (!e.content) s.linked = true;
        return { deployed: true, env: e.content ? e.content.env : null };
      },
    },
  },
  scenes: {
    'Nothing deployed yet': [
      scene('User answers the form', [
        start('s1'),
        user('Deploy the app.'),
        elicit('deploy', {}, deployForm, { action: 'accept', content: { env: 'staging', notify: true } }),
        expect('ELIC-FORM', 'the accepted answer reached the tool', (s) => s.deployed[0] === 'staging'),
        say('Deployed to staging.'),
        stop(),
      ]),
      scene('User declines', [
        start('s1'),
        user('Deploy the app.'),
        elicit('deploy', {}, deployForm, { action: 'decline' }),
        expect('ELIC-DECLINE', 'nothing was deployed', (s) => s.deployed.length === 0),
        say('You declined, so I did not deploy.'),
        stop(),
      ]),
      scene('Sign-in goes through a URL', [
        start('s1'),
        user('Deploy the app.'),
        elicit('deploy', {}, loginUrl, { action: 'accept' }),
        expect('ELIC-URL', 'the provider link was approved without content', (s) => s.linked === true),
        expect('ELIC-SECRET', 'the sign-in went out of band in url mode, not through a form, with no problems flagged',
          (s, r, ev) => ev.type === 'elicit' && ev.mode === 'url' && !ev.request.requestedSchema && ev.problems.length === 0),
        say('Signed in.'),
        stop(),
      ]),
    ],
  },
});
