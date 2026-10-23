/**
 * Rejeu du rapport d'un jour, dans le conteneur :
 *
 *   docker exec ltm-reporting node dist/report-cli.js --date AAAA-MM-JJ
 *
 * Recalcule le jour et met `daily_reports` à jour ; Slack ne reçoit le
 * rapport que s'il ne l'a jamais reçu et que `REPORT_SLACK` ne coupe pas
 * l'envoi (mêmes règles que le service). Un jour `muted` part au rejeu si
 * l'envoi est rouvert.
 */
import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import type { MongoClient } from 'mongodb';
import { connectMongo, createReportDeps } from './app.module';
import { readConfig, type ReportingConfig } from './config';
import { parisDayRange } from './report/paris-day';
import { runReport, type RunResult } from './report/report-run';

export function dateArg(argv: readonly string[]): string {
  const index = argv.indexOf('--date');
  const day = index === -1 ? undefined : argv[index + 1];
  if (!day) throw new Error('usage : report-cli --date AAAA-MM-JJ');
  parisDayRange(day);
  return day;
}

export async function runReportCli(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  connect: (config: ReportingConfig) => Promise<MongoClient> = connectMongo,
): Promise<RunResult> {
  const day = dateArg(argv);
  const config = readConfig(env);
  if (!config.report) throw new Error('rapport désactivé : STRIPE_KEY_HUB et STRIPE_KEY_LEGACY absentes');
  const client = await connect(config);
  try {
    return await runReport(createReportDeps(config, config.report, client, new Logger('report-cli')), day);
  } finally {
    await client.close();
  }
}

const RESULT_NOTES: Partial<Record<RunResult, string>> = { muted: ' (enregistré, envoi Slack coupé par REPORT_SLACK)' };

/** Code de sortie du processus : 0 si le rapport a tourné, 1 sinon. */
export async function exitCodeOf(run: Promise<RunResult>, log: Pick<Console, 'log' | 'error'> = console): Promise<number> {
  try {
    const result = await run;
    log.log(`rapport : ${result}${RESULT_NOTES[result] ?? ''}`);
    return 0;
  } catch (error) {
    log.error(`rapport en échec : ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (require.main === module) {
  void exitCodeOf(runReportCli(process.argv.slice(2), process.env)).then((code) => {
    process.exitCode = code;
  });
}
