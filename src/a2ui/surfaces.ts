import { EventEmitter } from 'node:events';
import { CATALOG_ID } from './catalog.ts';
import { setPointer } from './protocol.ts';
import type { Component, Json, ServerMessage } from './protocol.ts';

interface SurfaceState {
  components: Map<string, Component>;
  dataModel: Json;
}

/**
 * The server-side copy of every live surface. Each change is emitted as an A2UI
 * message ('message' event) and kept, so a renderer that connects later can be
 * brought up to date with snapshot().
 */
export class Surfaces extends EventEmitter {
  private readonly surfaces = new Map<string, SurfaceState>();
  private readonly owners = new Map<string, string>();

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
  create(surfaceId: string, components: Component[], dataModel: Json = {}, owner?: string): void {
    if (this.surfaces.has(surfaceId)) this.delete(surfaceId);
    const model = structuredClone(dataModel);
    this.surfaces.set(surfaceId, { components: new Map(components.map((c) => [c.id, c])), dataModel: model });
    if (owner !== undefined) this.owners.set(surfaceId, owner);
    this.send({ version: '1.0', createSurface: { surfaceId, catalogId: CATALOG_ID, components, dataModel: model } });
  }

  updateComponents(surfaceId: string, components: Component[]): void {
    const surface = this.surfaces.get(surfaceId);
    if (!surface) throw new Error(`Unknown surface: ${surfaceId}`);
    for (const component of components) surface.components.set(component.id, component);
    this.send({ version: '1.0', updateComponents: { surfaceId, components } });
  }

  /** Like updateComponents, for a full rebuild: the components that are not in `components` are dropped from the kept copy. */
  replaceComponents(surfaceId: string, components: Component[]): void {
    const surface = this.surfaces.get(surfaceId);
    if (!surface) throw new Error(`Unknown surface: ${surfaceId}`);
    surface.components = new Map(components.map((c) => [c.id, c]));
    this.send({ version: '1.0', updateComponents: { surfaceId, components } });
  }

  setData(surfaceId: string, path: string, value: Json): void {
    const surface = this.surfaces.get(surfaceId);
    if (!surface) throw new Error(`Unknown surface: ${surfaceId}`);
    surface.dataModel = setPointer(surface.dataModel, path, structuredClone(value));
    this.send({ version: '1.0', updateDataModel: { surfaceId, path, value } });
  }

  delete(surfaceId: string): void {
    if (!this.surfaces.delete(surfaceId)) return;
    this.owners.delete(surfaceId);
    this.send({ version: '1.0', deleteSurface: { surfaceId } });
  }

  /** The data model of a surface, or undefined when it is not open. */
  data(surfaceId: string): Json | undefined {
    return this.surfaces.get(surfaceId)?.dataModel;
  }

  /** Messages that rebuild the current state in a new renderer. */
  snapshot(): ServerMessage[] {
    return [...this.surfaces].map(([surfaceId, surface]) => ({
      version: '1.0',
      createSurface: {
        surfaceId,
        catalogId: CATALOG_ID,
        components: [...surface.components.values()],
        dataModel: surface.dataModel,
      },
    }));
  }

  private send(message: ServerMessage): void {
    this.emit('message', message);
  }
}
