import { EventEmitter } from 'node:events';
import { OpenState } from '../agents/open-state.ts';
import { CATALOG_ID } from './catalog.ts';
import type { Component, Json, ServerMessage } from './protocol.ts';

interface SurfaceState {
  components: Map<string, Component>;
}

/**
 * The server-side copy of every live surface. Each change is emitted as an A2UI
 * message ('message' event) and kept, so a renderer that connects later can be
 * brought up to date with snapshot(). Their data is kept in `state`, the plain
 * state of what is open.
 */
export class Surfaces extends EventEmitter {
  private readonly surfaces = new Map<string, SurfaceState>();
  private readonly owners = new Map<string, string>();
  readonly state: OpenState;

  constructor(state = new OpenState()) {
    super();
    this.state = state;
  }

  has(surfaceId: string): boolean {
    return this.surfaces.has(surfaceId);
  }

  ids(): string[] {
    return [...this.surfaces.keys()];
  }

  /** The agent that declared a surface, or undefined for a surface of the workspace itself. */
  ownerOf(surfaceId: string): string | undefined {
    return this.owners.get(surfaceId);
  }

  /**
   * Set by the dashboard: the components that a surface shows (its customization applied, the Customize control
   * added) for the ones it builds, or undefined for a surface that cannot be customized. `update` gets the changed
   * components only and returns all of them; the other modes get all.
   */
  decorate: ((surfaceId: string, components: Component[], mode: 'create' | 'update' | 'replace') => Component[] | undefined) | undefined;

  /** `owner` comes from the registration of the surface, never from its content. */
  create(surfaceId: string, built: Component[], data: Json = {}, owner?: string): void {
    if (this.surfaces.has(surfaceId)) this.delete(surfaceId);
    const components = this.decorate?.(surfaceId, built, 'create') ?? built;
    // The request field of Customize binds to `/customize/request` of the surface it is in.
    const dataModel = components !== built && data !== null && typeof data === 'object' && !Array.isArray(data) ? { ...data, customize: { request: '' } } : data;
    const model = structuredClone(dataModel);
    this.surfaces.set(surfaceId, { components: new Map(components.map((c) => [c.id, c])) });
    this.state.open(surfaceId, model);
    if (owner !== undefined) this.owners.set(surfaceId, owner);
    this.send({ version: '1.0', createSurface: { surfaceId, catalogId: CATALOG_ID, components, dataModel: model } });
  }

  updateComponents(surfaceId: string, built: Component[]): void {
    const surface = this.surfaces.get(surfaceId);
    if (!surface) throw new Error(`Unknown surface: ${surfaceId}`);
    const components = this.decorate?.(surfaceId, built, 'update') ?? built;
    for (const component of components) surface.components.set(component.id, component);
    this.send({ version: '1.0', updateComponents: { surfaceId, components } });
  }

  /** Like updateComponents, for a full rebuild: the components that are not in `components` are dropped from the kept copy. */
  replaceComponents(surfaceId: string, built: Component[]): void {
    const surface = this.surfaces.get(surfaceId);
    if (!surface) throw new Error(`Unknown surface: ${surfaceId}`);
    const components = this.decorate?.(surfaceId, built, 'replace') ?? built;
    surface.components = new Map(components.map((c) => [c.id, c]));
    this.send({ version: '1.0', updateComponents: { surfaceId, components } });
  }

  setData(surfaceId: string, path: string, value: Json): void {
    if (!this.surfaces.has(surfaceId)) throw new Error(`Unknown surface: ${surfaceId}`);
    this.state.set(surfaceId, path, value);
    this.send({ version: '1.0', updateDataModel: { surfaceId, path, value } });
  }

  delete(surfaceId: string): void {
    if (!this.surfaces.delete(surfaceId)) return;
    this.owners.delete(surfaceId);
    this.state.close(surfaceId);
    this.send({ version: '1.0', deleteSurface: { surfaceId } });
  }

  /** The data model of a surface, or undefined when it is not open. */
  data(surfaceId: string): Json | undefined {
    return this.state.data(surfaceId);
  }

  /** Messages that rebuild the current state in a new renderer. */
  snapshot(): ServerMessage[] {
    return [...this.surfaces].map(([surfaceId, surface]) => ({
      version: '1.0',
      createSurface: {
        surfaceId,
        catalogId: CATALOG_ID,
        components: [...surface.components.values()],
        dataModel: this.state.data(surfaceId)!,
      },
    }));
  }

  private send(message: ServerMessage): void {
    this.emit('message', message);
  }
}
