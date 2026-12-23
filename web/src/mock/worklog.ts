// Work-memory endpoints (worklog_http.py) served from the C6 schemas' examples.
import memoryProjectsSchema from '../../../protocol/C6-agentd-api/schemas/memory-projects.json';
import memorySessionsSchema from '../../../protocol/C6-agentd-api/schemas/memory-sessions.json';
import { paused } from './memory';
import { ok } from './respond';
import type { MockRoute } from './types';

const memorySessions = memorySessionsSchema.examples[0]!;
const memoryProjects = memoryProjectsSchema.examples[0]!;

export const routes: MockRoute[] = [
  {
    method: 'GET', path: '/memory/sessions',
    handler: ({ query }) => {
      const project = query.get('project');
      const day = project === null ? (query.get('day') ?? memorySessions.day) : null;
      return ok({ day, sessions: paused() ? [] : memorySessions.sessions.filter((session) => (project === null ? day === memorySessions.day : session.project === project)) });
    },
  },
  { method: 'GET', path: '/memory/projects', handler: () => ok({ projects: paused() ? [] : memoryProjects.projects }) },
];
