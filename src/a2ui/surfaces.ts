import { EventEmitter } from 'node:events';
import { OpenState } from '../agents/open-state.ts';
import { CATALOG_ID } from './catalog.ts';
import type { Component, Json, ServerMessage } from './protocol.ts';

interface SurfaceState {
  components: Map<string, Component>;
}

/**
 * The components of every live surface. Each change is emitted as an A2UI
 * message ('message' event) and kept, so a renderer that connects later can be
 * brought up to date with snapshot(). Their data is in `state`, the plain
 * state of what is open: what is set or closed there is followed here.
 */
export class Surfaces extends EventEmitter {
  private readonly surfaces = new Map<string, SurfaceState>();
  private readonly owners = new Map<string, string>();
  readonly state: OpenState;

  constructor(state = new OpenState()) {
    super();
    this.state = state;
    state.watch((change) => {
      if (!this.surfaces.has(change.id)) return;
      if ('closed' in change) return this.forget(change.id);
      this.send({ version: '1.0', updateDataModel: { surfaceId: change.id, path: change.path, value: change.value } });
    });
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

  /** `owner` comes from the registration of the surface, never from its content. */
  create(surfaceId: string, components: Component[], data: Json = {}, owner?: string): void {
    this.state.open(surfaceId, data);
    this.register(surfaceId, components, owner);
  }

  /** Gives the entry that was just opened in `state` its components. */
  register(surfaceId: string, components: Component[], owner?: string): void {
    if (this.surfaces.has(surfaceId)) this.forget(surfaceId);
    this.surfaces.set(surfaceId, { components: new Map(components.map((c) => [c.id, c])) });
    if (owner !== undefined) this.owners.set(surfaceId, owner);
    this.send({ version: '1.0', createSurface: { surfaceId, catalogId: CATALOG_ID, components, dataModel: this.state.data(surfaceId)! } });
  }

  updateComponents(surfaceId: string, components: Component[]): void {
    const surface = this.surfaces.get(surfaceId);
    if (!surface) throw new Error(`Unknown surface: ${surfaceId}`);
    for (const component of components) surface.components.set(component.id, component);
    this.send({ version: '1.0', updateComponents: { surfaceId, components } });
  }

  setData(surfaceId: string, path: string, value: Json): void {
    this.state.set(surfaceId, path, value);
  }

  delete(surfaceId: string): void {
    this.state.close(surfaceId);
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

  private forget(surfaceId: string): void {
    this.surfaces.delete(surfaceId);
    this.owners.delete(surfaceId);
    this.send({ version: '1.0', deleteSurface: { surfaceId } });
  }

  private send(message: ServerMessage): void {
    this.emit('message', message);
  }
}
