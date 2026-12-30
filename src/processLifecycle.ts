const SHUTDOWN_TIMEOUT_MS = 10_000;

export function createProcessLifecycle({ logger, closeLogging, process: target = process, timeoutMs = SHUTDOWN_TIMEOUT_MS }: any) {
  const resources: any[] = [];
  let shutdownTask: any;
  let exitCode = 0;
  const startedAt = Date.now();

  // Keep this path synchronous. It is also used when the logger transport has
  // failed, so the last process-level clue still reaches the console/file
  // wrapper that launched the executable.
  const diagnostic = (event: any, extra: any = {}) => {
    try {
      const memory = typeof target.memoryUsage === 'function' ? target.memoryUsage() : undefined;
      target.stderr.write(`${JSON.stringify({
        event,
        pid: target.pid,
        ppid: target.ppid,
        execPath: target.execPath,
        argv: target.argv,
        cwd: typeof target.cwd === 'function' ? target.cwd() : undefined,
        uptimeMs: Date.now() - startedAt,
        memory,
        ...extra
      })}\n`);
    } catch {
      // Diagnostics must never become a second failure during shutdown.
    }
  };

  const signal = (name: any) => {
    if (shutdownTask) {
      diagnostic('second_shutdown_signal', { signal: name });
      target.exit(1);
      return;
    }
    diagnostic('shutdown_signal', { signal: name });
    void shutdown(name);
  };
  const fatal = (error: any, reason = 'fatal error') => {
    exitCode = 1;
    diagnostic('fatal_error', { reason, error: serializeError(error) });
    logger.fatal({ err: error }, reason);
    return shutdown(reason, 1);
  };
  const listeners = {
    SIGINT: () => signal('SIGINT'),
    SIGTERM: () => signal('SIGTERM'),
    uncaughtException: (error: any) => void fatal(error, 'uncaught exception'),
    unhandledRejection: (reason: any) => void fatal(reason, 'unhandled rejection'),
    warning: (warning: any) => diagnostic('process_warning', { warning: serializeError(warning) }),
    beforeExit: (code: any) => diagnostic('before_exit', { code }),
    exit: (code: any) => diagnostic('process_exit', { code })
  };

  for (const [event, listener] of Object.entries(listeners)) target.on(event, listener);

  function shutdown(reason: any, code = 0) {
    exitCode = Math.max(exitCode, code);
    if (shutdownTask) return shutdownTask;
    shutdownTask = Promise.resolve().then(async () => {
      const deadline = setTimeout(() => {
        diagnostic('shutdown_timeout', { reason, timeoutMs });
        target.exit(1);
      }, timeoutMs);
      const details = { reason, pid: target.pid, ppid: target.ppid, uptimeMs: Date.now() - startedAt };
      logger.info(details, 'shutdown requested');
      diagnostic('shutdown_requested', details);
      try {
        for (const { name, stop } of [...resources].reverse()) {
          try {
            await stop();
          } catch (error) {
            exitCode = 1;
            logger.error({ err: error, resource: name }, 'resource shutdown failed');
          }
        }
        logger.info({ exitCode }, 'shutdown complete');
        await closeLogging();
      } catch (error) {
        exitCode = 1;
        diagnostic('logging_shutdown_failed', { error: serializeError(error) });
      } finally {
        clearTimeout(deadline);
        for (const [event, listener] of Object.entries(listeners)) target.off(event, listener);
        diagnostic('process_exit_requested', { code: exitCode });
        target.exit(exitCode);
      }
    });
    return shutdownTask;
  }

  return {
    get stopping() { return Boolean(shutdownTask); },
    add(name: any, stop: any) {
      if (shutdownTask) throw new Error('cannot add resources during shutdown');
      resources.push({ name, stop });
    },
    shutdown,
    fatal
  };
}

function serializeError(error: any) {
  if (error instanceof Error) return { name: error.name, message: error.message, stack: error.stack, cause: error.cause };
  if (error === undefined || error === null) return error;
  try {
    return typeof error === 'object' ? { ...error, text: String(error) } : { text: String(error) };
  } catch {
    return { text: '<unserializable>' };
  }
}
