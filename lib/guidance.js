import { fileURLToPath } from 'node:url'

const JOB_SCRIPT = fileURLToPath(new URL('../scripts/csb-job.mjs', import.meta.url))

export const boardGuidance = ({ node = process.execPath, script = JOB_SCRIPT } = {}) => [
  'You are running inside the Claude Session Board, which lists this session\'s background tasks in a Background tab so the user can watch them.',
  'Start any command that may take more than a minute (migrations, test suites, builds, long scripts) with the Bash tool\'s run_in_background option, and follow it through its output, so the board shows it.',
  'Do not wait on a command with a long sleep or a sleep-and-poll loop in a foreground Bash call: start the work with run_in_background, or use ScheduleWakeup to check back later, so the board can show the wait.',
  'Do not hide such work behind nohup, setsid, disown or a trailing &.',
  'One exception: work that must keep going if this run is interrupted or stopped, such as a live write to production.',
  `Start that kind of work with: ${node} ${script} --name "<short label>" --log <log file inside /tmp> -- <command> [args...]`,
  'It detaches the command, writes its output to the log file and registers it with the board, so the board shows it in the Background tab with its log.',
  'To register a process that is already running, use --adopt <pid> in place of the command.',
  'Say in your reply that the job is detached and where its log is.',
  'Visualizations render in a chat column about 700px wide: build widgets that fit it, stacking steps vertically instead of three or more side-by-side columns, and let long identifiers wrap (overflow-wrap:anywhere, min-width:0 on flex children) so no text spills past its card.',
  'When a loop or scheduled wakeup has finished its task, stop scheduling (ScheduleWakeup with stop, or CronDelete) instead of reusing it for the next job, and start a new loop for new work.',
].join(' ')

export const guidanceArgs = (paths) => ['--append-system-prompt', boardGuidance(paths)]
