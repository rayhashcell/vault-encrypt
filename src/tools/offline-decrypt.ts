import { CryptoHelperFactory } from "../services/CryptoHelperFactory.ts";
import { JsonFileEncoding } from "../services/FileDataHelper.ts";

export class OfflineDecrypt {

	public async decrypt( content:string, password: string ) : Promise<string | null> {

		try {
			const fileData = JsonFileEncoding.decode( content );
			const crypto = CryptoHelperFactory.BuildFromFileDataOrNull(fileData);
			return await crypto?.decryptFromBase64(fileData.encodedData, password) ?? null;
		} catch {
			return null;
		}
	}
}
declare global {
    interface Window { $: OfflineDecrypt; }
}

window.$ = new OfflineDecrypt();
