export class MemoryCache<T> {

	private values = new Map<string,T>();

	public put(key: string, value: T): void {
		this.values.set( key, value );
	}

	public getOrNull(key: string): T | null {
		return this.values.get(key) ?? null;
	}

	public getKeys(): string[] {
		return Array.from( this.values.keys() );
	}

	public removeKey( key: string ) : boolean{
		return this.values.delete( key );
	}

	public clear() {
		this.values.clear();
	}
}
