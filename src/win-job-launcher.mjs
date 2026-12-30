import { spawn } from 'node:child_process';

function launchFailed({ code, message }) {
  process.exitCode = 1;
  process.send({ code, message }, () => process.disconnect());
}

// This gate cannot start the harness until the worker owns our entire future subtree.
process.once('message', () => {
  process.send('ready');
  process.once('message', ({ binary, args, env, windowsVerbatimArguments }) => {
    let child;
    try {
      child = spawn(binary, args, {
        env,
        windowsVerbatimArguments,
        windowsHide: true,
        stdio: 'inherit',
      });
    } catch (error) {
      return launchFailed(error);
    }
    child.once('error', launchFailed);
    child.once('spawn', () => process.disconnect());
    child.once('exit', (code) => {
      process.exitCode = code ?? 1;
    });
  });
});
