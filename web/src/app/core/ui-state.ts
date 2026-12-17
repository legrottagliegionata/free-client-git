import type { RepoId } from '../../../../shared/api';
import type { UiChange } from './api';
import { FILTERS, type RepoFilter } from './repos';
import { COLORS } from './workspace-mark';

export type Tab = 'overview' | RepoId;

export type OverviewView = 'repos' | 'tickets';

export interface WorkspaceUi {
  tabs: readonly RepoId[];
  active: Tab;
  query: string;
  filter: RepoFilter | null;
  graph: Readonly<Record<RepoId, string>>;      // repository -> riferimento scelto nel grafo; assente = tutti i branch
  view: OverviewView;                           // panoramica
  find: string;                                 // filtro della panoramica
  open: Readonly<Record<string, boolean>>;      // parti della panoramica aperte o chiuse a mano; assente = come di partenza
}

/** Misure in pixel scelte trascinando i separatori; null = quella di partenza. */
export interface Layout { side: number | null; diff: number | null }

export interface UiState {
  active: string | null;                        // workspace
  sidebar: boolean;
  colors: ReadonlyMap<string, number>;          // workspace -> colore
  layout: Layout;
  workspaces: ReadonlyMap<string, WorkspaceUi>;
}

export const EMPTY_UI: WorkspaceUi = { tabs: [], active: 'overview', query: '', filter: null, graph: {}, view: 'tickets', find: '', open: {} };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function parseWorkspaceUi(value: unknown): WorkspaceUi {
  if (!isRecord(value)) return EMPTY_UI;
  const tabs = Array.isArray(value['tabs']) ? [...new Set(value['tabs'].filter((t): t is string => typeof t === 'string' && t !== 'overview'))] : [];
  const { active, query, filter, graph, view, find, open } = value;
  const only = <T>(record: unknown, type: string) => (isRecord(record) ? Object.fromEntries(Object.entries(record).filter((e): e is [string, T] => typeof e[1] === type)) : {});
  return {
    tabs,
    active: typeof active === 'string' && tabs.includes(active) ? active : 'overview',
    query: typeof query === 'string' ? query : '',
    filter: FILTERS.find((f) => f.key === filter)?.key ?? null,
    graph: only<string>(graph, 'string'),
    view: view === 'repos' ? 'repos' : 'tickets',
    find: typeof find === 'string' ? find : '',
    open: only<boolean>(open, 'boolean'),
  };
}

/** Il file può essere vecchio o danneggiato: ogni parte non valida torna al suo predefinito, senza toccare le altre. */
export function parseUi(raw: unknown): UiState {
  const state = isRecord(raw) ? raw : {};
  const workspaces = isRecord(state['workspaces']) ? Object.entries(state['workspaces']) : [];
  const colors = isRecord(state['colors']) ? Object.entries(state['colors']) : [];
  const layout = isRecord(state['layout']) ? state['layout'] : {};
  const size = (value: unknown) => (typeof value === 'number' && value > 0 ? value : null);
  return {
    active: typeof state['active'] === 'string' ? state['active'] : null,
    sidebar: state['sidebar'] !== false,
    colors: new Map(colors.filter((e): e is [string, number] => Number.isInteger(e[1]) && (e[1] as number) >= 0 && (e[1] as number) < COLORS)),
    layout: { side: size(layout['side']), diff: size(layout['diff']) },
    workspaces: new Map(workspaces.map(([id, value]) => [id, parseWorkspaceUi(value)])),
  };
}

/** Da mandare al server: solo i workspace cambiati qui, più le voci generali e i colori se sono cambiati. */
export function uiChange(state: UiState, changed: ReadonlySet<string>, general: boolean, colors: boolean): UiChange {
  const workspaces = Object.fromEntries([...changed].flatMap((id) => { const ui = state.workspaces.get(id); return ui ? [[id, ui]] : []; }));
  return { ...(general ? { active: state.active, sidebar: state.sidebar, layout: state.layout } : {}), ...(colors ? { colors: Object.fromEntries(state.colors) } : {}), ...(changed.size ? { workspaces } : {}) };
}
