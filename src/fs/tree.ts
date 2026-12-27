// The in-memory VFS tree. Nodes are linked (parent + children map) and
// addressed by absolute normalized path. The fs service owns policy
// (permissions are enforced at the gateway, quota and seeding live there);
// the tree owns structure and is deliberately dumb: it moves nodes around
// and nothing else.

import type { StoredMeta } from './store';

export interface FsNode {
  /** Absolute, normalized path. */
  path: string;
  /** Final path component; "" for the root. */
  name: string;
  parent: FsNode | null;
  children: Map<string, FsNode>;
  kind: 'file' | 'dir';
  /** File contents. Directories leave this unset. */
  data?: Uint8Array;
  meta: StoredMeta;
}

export class FileTree {
  private readonly nodes = new Map<string, FsNode>();
  readonly root: FsNode;

  constructor() {
    this.root = {
      path: '/',
      name: '',
      parent: null,
      children: new Map(),
      kind: 'dir',
      meta: { size: 0, mtime: 0, mode: '755', owner: 'user' },
    };
    this.nodes.set('/', this.root);
  }

  exists(path: string): boolean {
    return this.nodes.has(path);
  }

  get(path: string): FsNode | undefined {
    return this.nodes.get(path);
  }

  /** Every node in the tree, root included. */
  all(): FsNode[] {
    return [...this.nodes.values()];
  }

  /** Direct children of a directory, sorted by name. */
  readdir(parent: FsNode): FsNode[] {
    return [...parent.children.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * The node at `path` and every descendant, depth-first. Used by recursive
   * removal and by directory moves (which must re-path every descendant).
   */
  subtree(node: FsNode): FsNode[] {
    const out: FsNode[] = [node];
    for (const child of node.children.values()) {
      out.push(...this.subtree(child));
    }
    return out;
  }

  /**
   * Create a directory node. Throws only on programmer error (a child name
   * already taken by a different node); the service validates first.
   */
  addDir(path: string, name: string, parent: FsNode, meta: StoredMeta): FsNode {
    const node: FsNode = { path, name, parent, children: new Map(), kind: 'dir', meta };
    this.nodes.set(path, node);
    parent.children.set(name, node);
    return node;
  }

  /** Create a file node under an existing directory. */
  addFile(path: string, name: string, parent: FsNode, data: Uint8Array, meta: StoredMeta): FsNode {
    const node: FsNode = { path, name, parent, children: new Map(), kind: 'file', data, meta };
    this.nodes.set(path, node);
    parent.children.set(name, node);
    return node;
  }

  /** Detach a node from its parent and the index. */
  detach(node: FsNode): void {
    this.nodes.delete(node.path);
    const parent = node.parent;
    if (parent !== null) parent.children.delete(node.name);
    node.parent = null;
  }

  /**
   * Attach a node (and, transitively, its whole subtree) under a new parent
   * at a new path. The caller first removes the node from its old parent's
   * children map. Only path strings, parent links and the index change;
   * the relative structure below the node is untouched.
   */
  repath(node: FsNode, newPath: string, newName: string, newParent: FsNode): void {
    const oldPath = node.path;
    const affected = this.subtree(node); // node + descendants, still on old paths
    // Re-key the index: drop every old path first, then insert the new ones.
    for (const member of affected) this.nodes.delete(member.path);
    // Shift the path prefix across the subtree.
    for (const member of affected) {
      member.path = `${newPath}${member.path.slice(oldPath.length)}`;
    }
    // Re-link structure and index.
    node.name = newName;
    node.parent = newParent;
    newParent.children.set(newName, node);
    for (const member of affected) this.nodes.set(member.path, member);
  }
}
