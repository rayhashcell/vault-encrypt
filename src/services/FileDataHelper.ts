import { CryptoHelperFactory } from "./CryptoHelperFactory.ts";

export class FileData {
	
	public version = '2.0';
	public hint: string;
	public encodedData:string;

	constructor( version:string, hint:string, encodedData:string ){
		this.version = version;
		this.hint = hint;
		this.encodedData = encodedData;
	}
}

export class FileDataHelper{

	public static DEFAULT_VERSION = '2.0';

	public static async encrypt( pass: string, hint:string, text:string ) : Promise<FileData>{
		const crypto = CryptoHelperFactory.BuildDefault();
		const encryptedData = await crypto.encryptToBase64(text, pass);
		return new FileData( FileDataHelper.DEFAULT_VERSION, hint, encryptedData);
	}

	public static async decrypt( data: FileData, pass:string ) : Promise<string|null>{
		const crypto = CryptoHelperFactory.BuildFromFileDataOrNull( data );
		if ( crypto == null ){
			return null;
		}
		return await crypto.decryptFromBase64( data.encodedData, pass );
	}

	public static isSupported( data: FileData ) : boolean{
		return CryptoHelperFactory.BuildFromFileDataOrNull( data ) != null;
	}
}

export class JsonFileEncoding {
	public static encode(data: FileData): string {
		return JSON.stringify(data, null, 2);
	}

	public static tryDecode(text: string): FileData | null {
		try {
			return this.decode(text);
		} catch {
			return null;
		}
	}

	public static decode(text: string): FileData {
		const data = JSON.parse(text);
		if (typeof data?.version !== 'string' || typeof data.hint !== 'string' ||
			typeof data.encodedData !== 'string' || !data.encodedData.length) {
			throw new Error('Invalid encrypted file data');
		}
		return data;
	}
}
