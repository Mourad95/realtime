import type { Db } from 'mongodb';
import { AssistantStore } from '../src/store';
import { memoryCollection } from './memory-collection';

/** Le magasin sur deux collections en mémoire, exposées pour lire ce qu'il écrit. */
export function storeSetup() {
  const collections = { assistant_quota: memoryCollection(), assistant_budget: memoryCollection() };
  const db = { collection: (name: keyof typeof collections) => collections[name] } as unknown as Db;
  return { store: new AssistantStore(db), ...collections };
}
