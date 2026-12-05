import { toIso } from '../lib/dto.ts';

type TeamRow = { id: string; name: string; parent_team_id: string | null; created_at: Date | string };
export const teamDto = (t: TeamRow) => ({ id: t.id, name: t.name, parent_team_id: t.parent_team_id, created_at: toIso(t.created_at) });
