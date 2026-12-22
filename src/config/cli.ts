import { readFileSync } from 'node:fs';
import { Command } from 'commander';

declare const __XYSKY_VERSION__: string | undefined;

// Executable builds inline metadata; ordinary source runs still read package.json.
const version: string = typeof __XYSKY_VERSION__ === 'string'
  ? __XYSKY_VERSION__
  : (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version;

/** Parsed CLI result: an optional config path plus raw per-section overrides. */
export interface ParsedCliArgs {
  configFile: string | undefined;
  overrides: Record<string, Record<string, unknown>>;
  help: boolean;
  version: boolean;
}

/** Fresh Commander instance; option declarations generate help/version and strict parsing. */
export function createCli() {
  const cli = new Command('xysky-udp').description('Run one XYSKY UDP room').usage('[options]').exitOverride();
  for (const [flag, description] of [
    ['--config <PATH>', 'YAML config path (default: ./config.yml); debug.yml is adjacent'],
    ['--host <HOST>', 'ENet UDP bind hostname or IP address'],
    ['--port <PORT>', 'ENet UDP port (1-65535)'],
    ['--public-uri <URI>', 'Advertised host:port or udp://host:port'],
    ['--qwd-url <URL>', 'QWD ws:// or wss:// URL; empty string runs standalone'],
    ['--qwd-token <TOKEN>', 'Bearer token sent with the QWD upgrade'],
    ['--log-level <LEVEL>', 'fatal | error | warn | info | debug | trace | silent'],
    ['--max-peers <COUNT>', 'ENet connection slots (1-4095; joined players capped at 8)'],
    ['--channels <COUNT>', 'ENet channel count (1-255)'],
    ['--tick-rate <HZ>', 'Synchronization ticks per second (1-1000)'],
    ['--snapshot-interval-ms <MS>', 'Pong / PlayerState / ACK interval (0 = room tick, 1-1000 ms = override)'],
    ['--max-packet-bytes <BYTES>', 'Maximum client packet bytes (1-33554432)'],
    ['--bad-packet-limit <COUNT>', 'Malformed packets before closing a session (1-1000000)'],
    ['--move-timeout-ms <MS>', 'Stuck-MOVING timeout (1-2147483647 ms)'],
    ['--player-state-decode <MODE>', 'full | basic'],
    ['--metrics-host <HOST>', 'Prometheus HTTP bind hostname or IP address'],
    ['--metrics-port <PORT>', 'Prometheus HTTP TCP port (1-65535)']
  ]) cli.option(flag, description);
  cli.option('--pretty', 'Enable human-readable logs').option('--no-pretty', 'Emit structured JSON logs');
  cli.option('--metrics', 'Enable Prometheus HTTP listener').option('--no-metrics', 'Disable Prometheus HTTP listener');
  cli.helpOption('-h, --help', 'Display this message').version(version, '-v, --version', 'Display version number');
  // The main entry point reports thrown errors; do not duplicate them on stderr.
  cli.configureOutput({ writeErr: () => {} });
  return cli;
}

const numericValue = (value: unknown): unknown => {
  // Deliberately reject empty strings, whitespace and booleans.
  // Bounds/integrality remain the reusable Zod schema's responsibility.
  if (typeof value !== 'string' || !/^[+-]?\d+(?:\.\d+)?$/u.test(value)) return value;
  return Number(value);
};

/**
 */
export function parseCliArgs(argv: string[] = process.argv.slice(2)): ParsedCliArgs {
  const cli = createCli();
  try {
    cli.parse(argv, { from: 'user' });
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === 'commander.helpDisplayed' || code === 'commander.version') {
      return { configFile: undefined, overrides: {}, help: code === 'commander.helpDisplayed', version: code === 'commander.version' };
    }
    throw error;
  }
  const options: Record<string, any> = cli.opts();
  if (options.config !== undefined && options.config.trim() === '') {
    throw new Error('--config requires a non-empty path');
  }

  const overrides: Record<string, Record<string, unknown>> = {};
  const set = (section: string, key: string, value: unknown): void => {
    if (value !== undefined) {
      overrides[section] ??= {};
      overrides[section][key] = value;
    }
  };
  for (const [option, key] of [
    ['host', 'host'], ['publicUri', 'public_uri'], ['playerStateDecode', 'player_state_decode']
  ]) set('room', key, options[option]);
  for (const [option, key] of [
    ['port', 'port'], ['maxPeers', 'max_peers'], ['channels', 'channels'],
    ['tickRate', 'tick_rate'], ['snapshotIntervalMs', 'snapshot_interval_ms'], ['maxPacketBytes', 'max_packet_bytes'],
    ['badPacketLimit', 'bad_packet_limit'], ['moveTimeoutMs', 'move_timeout_ms']
  ]) set('room', key, options[option] === undefined ? undefined : numericValue(options[option]));
  set('qwd', 'url', options.qwdUrl);
  set('qwd', 'token', options.qwdToken);
  set('logging', 'level', options.logLevel);
  set('logging', 'pretty', options.pretty);
  set('metrics', 'enabled', options.metrics);
  set('metrics', 'host', options.metricsHost);
  set('metrics', 'port', options.metricsPort === undefined ? undefined : numericValue(options.metricsPort));
  return { configFile: options.config, overrides, help: false, version: false };
}
