/**
 * Intrusive Doubly-Linked List (`struct list_head` equivalent).
 *
 * Pure, policy-agnostic Layer 1 container with zero dependencies on MM or algorithm logic:
 * - O(1) `addHead` (`list_add`), `addTail` (`list_add_tail`), and `remove` (`list_del`).
 * - Safe bidirectional traversal (`walkSafe`, mirroring `list_for_each_entry_safe()`) supporting
 *   optional cursor starting node (`startFrom`) and wrap-around for clock/SIEVE hands.
 */

export interface ListHeadLink<TItem> {
  listId: string | null;
  prev: TItem | null;
  next: TItem | null;
}

export interface ListableItem<TItem> {
  readonly lru: ListHeadLink<TItem>;
}

export type ListWalkDirection = 'tail_to_head' | 'head_to_tail';

export class LruList<TItem extends ListableItem<TItem>> {
  readonly id: string;
  private _head: TItem | null = null; // MRU / newest end
  private _tail: TItem | null = null; // LRU / oldest end
  private _length = 0;

  constructor(id: string) {
    this.id = id;
  }

  get head(): TItem | null {
    return this._head;
  }

  get tail(): TItem | null {
    return this._tail;
  }

  get length(): number {
    return this._length;
  }

  clear(): void {
    let cur = this._head;
    while (cur) {
      const next = cur.lru.next;
      cur.lru.prev = null;
      cur.lru.next = null;
      cur.lru.listId = null;
      cur = next;
    }
    this._head = null;
    this._tail = null;
    this._length = 0;
  }

  /** `list_add()` — insert at head (MRU / newest). */
  addHead(item: TItem): void {
    item.lru.listId = this.id;
    item.lru.prev = null;
    item.lru.next = this._head;
    if (this._head) {
      this._head.lru.prev = item;
    } else {
      this._tail = item;
    }
    this._head = item;
    this._length++;
  }

  /** `list_add_tail()` — insert at tail (LRU / oldest). */
  addTail(item: TItem): void {
    item.lru.listId = this.id;
    item.lru.next = null;
    item.lru.prev = this._tail;
    if (this._tail) {
      this._tail.lru.next = item;
    } else {
      this._head = item;
    }
    this._tail = item;
    this._length++;
  }

  /** `list_del()` — unlink item from this list in O(1). */
  remove(item: TItem): boolean {
    if (item.lru.listId !== this.id) return false;
    const prev = item.lru.prev;
    const next = item.lru.next;
    if (prev) {
      prev.lru.next = next;
    } else {
      this._head = next;
    }
    if (next) {
      next.lru.prev = prev;
    } else {
      this._tail = prev;
    }
    item.lru.prev = null;
    item.lru.next = null;
    item.lru.listId = null;
    this._length--;
    return true;
  }

  /** Read-only snapshot from head -> tail (for UI visualization; not charged as a scan). */
  toArray(): TItem[] {
    const out: TItem[] = [];
    let cur = this._head;
    while (cur) {
      out.push(cur);
      cur = cur.lru.next;
    }
    return out;
  }

  /**
   * Walk items safely (`list_for_each_entry_safe`), invoking `onVisit(item)` for each node.
   * Returning `false` stops traversal immediately. Saves the next neighbor before calling
   * `onVisit`, allowing safe `list_move` / `list_del` mutations during iteration.
   */
  walkSafe(
    direction: ListWalkDirection,
    onVisit: (item: TItem) => boolean | void,
    options?: { startFrom?: TItem | null; wrap?: boolean; maxSteps?: number }
  ): number {
    if (this._length === 0) return 0;

    const wrap = options?.wrap ?? false;
    const maxSteps = options?.maxSteps ?? this._length * 4 + 16;
    let cur: TItem | null =
      options?.startFrom && options.startFrom.lru.listId === this.id
        ? options.startFrom
        : direction === 'tail_to_head'
          ? this._tail
          : this._head;

    let visited = 0;
    while (cur && visited < maxSteps) {
      const nextStep: TItem | null =
        direction === 'tail_to_head' ? cur.lru.prev : cur.lru.next;
      visited++;
      const cont = onVisit(cur);
      if (cont === false) break;
      if (this._length === 0) break;
      if (nextStep && nextStep.lru.listId === this.id) {
        cur = nextStep;
      } else if (wrap) {
        cur = direction === 'tail_to_head' ? this._tail : this._head;
      } else {
        cur = null;
      }
    }
    return visited;
  }
}
