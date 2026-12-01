export const PACKAGE_NAME = '@unicontext/mcp';

export {
  coverageHint,
  createMcpServer,
  mcpToolNames,
  DEFAULT_MCP_VERSION,
  ESTIMATE_HINT_JA,
  HOW_TO_CONFIRM,
  MCP_SERVER_NAME,
  ATTENDANCE_INSTRUCTION_EN,
  ATTENDANCE_INSTRUCTION_JA,
  EXTERNAL_SIGNAL_INSTRUCTION_EN,
  EXTERNAL_SIGNAL_INSTRUCTION_JA,
  RECORDING_INSTRUCTION_EN,
  RECORDING_INSTRUCTION_JA,
  REMOTE_SERVER_INSTRUCTIONS,
  REMOTE_WRITE_SERVER_INSTRUCTIONS,
  SERVER_INSTRUCTIONS,
  UNKNOWN_DEADLINE_POLICY_EN,
  UNKNOWN_DEADLINE_POLICY_JA,
  type McpDeps,
  type McpSurface,
  type ToolCallEvent,
} from './server.js';
export { handleMcpHttp, runStdioServer } from './transports.js';
export * from './access.js';
export * from './bug-report.js';
export {
  applyProposal,
  DEFAULT_PROPOSAL_TTL_MS,
  ProposalStore,
  type CreateProposalInput,
  type Proposal,
  type ProposalStatus,
} from './proposals.js';
export {
  buildAssignments,
  OPEN_TASK_STATUSES,
  type AssignmentFilter,
  type AssignmentItem,
} from './assignments.js';
export {
  buildEnvelope,
  type CitationRef,
  collect,
  compactEnvelope,
  type EnvelopeOptions,
  type McpEnvelope,
} from './envelope.js';
export { listCourses, resolveCourse, type ResolvedCourse } from './courses.js';
export { COURSE_LIMITS_FOR_AI, trimCourseForAi } from './trim.js';
export {
  getCreditSummary,
  getSyllabus,
  getSyllabusFetching,
  searchSyllabus,
  SYLLABUS_CONNECTOR,
  SYLLABUS_FETCH_WAIT_MS,
  type SyllabusDetailFetcher,
  type SyllabusToolOutput,
} from './syllabus.js';
export {
  compactAddition,
  INGEST_RESULT_SHAPE,
  ingestLectureShape,
  ingestOutput,
  WRITE_TOOLS,
  writeOutput,
} from './additions.js';
export {
  inProcessSyncStarter,
  REFRESH_MAX_WAIT_MS,
  REFRESH_TOOL,
  refreshShape,
  refreshSources,
  registerRefreshTools,
  type RefreshResult,
  type SyncStart,
  type SyncStarter,
} from './refresh.js';
