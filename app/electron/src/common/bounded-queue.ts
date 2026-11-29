// Bounded FIFO queue with oldest-item eviction and front put-back on failed batches.

export class BoundedQueue<T> {
  static readonly CAPACITY = 500;
  static readonly BATCH = 50;
  private readonly items: T[] = [];
  private droppedCount = 0;
  private readonly capacity: number;
  private readonly batchSize: number;

  constructor(capacity = BoundedQueue.CAPACITY, batchSize = BoundedQueue.BATCH) {
    this.capacity = capacity;
    this.batchSize = batchSize;
  }

  get count(): number { return this.items.length; }
  get dropped(): number { return this.droppedCount; }
  protected get all(): readonly T[] { return this.items; }

  append(more: readonly T[]): void {
    this.items.push(...more);
    this.trim();
  }

  drain(max: number = this.batchSize): T[] {
    return this.items.splice(0, max);
  }

  /** A batch whose post failed goes back to the front. */
  putBack(batch: readonly T[]): void {
    this.items.unshift(...batch);
    this.trim();
  }

  private trim(): void {
    const over = this.items.length - this.capacity;
    if (over <= 0) return;
    this.items.splice(0, over);
    this.droppedCount += over;
  }
}
