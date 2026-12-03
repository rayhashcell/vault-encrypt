import * as yargs from 'yargs'
import { hideBin } from 'yargs/helpers'
import * as fs from 'node:fs';
import * as path from 'node:path';
import { FileDataHelper, JsonFileEncoding } from "../services/FileDataHelper.ts";
import * as Constants from '../services/Constants.ts';

interface Listing {
    featureType: 'WholeNote';
    fullPath: string;
    relativePath: string;
    extension: string;
    content: string | undefined;
}

class ListCommandHandler {
    

    async argHandler( format : string ) {

        const cwd = process.cwd();

        let onStart : () => void;
        let onListing : (l:Listing) => void;
        let onEnd : () => void;
        
        const listings: Listing[] = [];


        if ( format === 'csv') {
            
            onStart = () => console.log( 'feature,fullPath,relativePath,extension' );
            onListing = (l) => console.log( `"${l.featureType}","${l.fullPath}","${l.relativePath}","${l.extension}"` );
            onEnd = () => {};

        } else if (format == 'json') {

            onStart = () => {};
            onListing = (l) => listings.push( l );
            onEnd = () => console.log( JSON.stringify( listings, null, 2 ) );

        } else if (format === 'table') {

            onStart = () => {};
            onListing = (l) => listings.push( l );
            onEnd = () => console.table( listings );

        }else{
            // Default
            onStart = () => {};
            onListing = (l) => console.log( `${l.relativePath}` );
            onEnd = () => {};
        }


        await this.output(
            cwd,
            onStart,
            onListing,
            onEnd
        );

    }

    async output(
        dir : string,
        startCallback : () => void,
        perItemCallback : (l:Listing) => void,
        endCallback : () => void
    ) : Promise<void> {
        startCallback();
        for await (const l of Utils.listings(dir)) {
            perItemCallback(l);
        }
        endCallback();
    }


}

async function decryptNote(file: Listing, passwords: string[]) {
    const source = await fs.promises.readFile(file.fullPath, 'utf8');
    const data = JsonFileEncoding.tryDecode(source);
    if (!data || !FileDataHelper.isSupported(data)) {
        throw new Error('Invalid or unsupported encrypted note');
    }

    for (const [index, password] of passwords.entries()) {
        const text = await FileDataHelper.decrypt(data, password);
        if (text !== null) {
            return { text, passwordNumber: index + 1 };
        }
    }
    throw new Error('Unable to decrypt');
}

class TestCommandHandler {
    async argHandler(passwords: string[], onlyListFails: boolean) {
        for await (const file of Utils.listings(process.cwd())) {
            try {
                const { passwordNumber } = await decryptNote(file, passwords);
                if (!onlyListFails) {
                    console.log(`PASSED => ${file.relativePath} => password #${passwordNumber} => ${file.featureType}`);
                }
            } catch (error) {
                console.error(`FAILED => ${file.relativePath} => ${error}`);
                process.exitCode = 1;
            }
        }
    }
}

async function writeNewMarkdown(output: string, text: string): Promise<void> {
    await fs.promises.mkdir(path.dirname(output), { recursive: true });
    const handle = await fs.promises.open(output, 'wx', 0o600);
    try {
        await handle.writeFile(text, 'utf8').finally(() => handle.close());
    } catch (error) {
        await fs.promises.unlink(output);
        throw error;
    }
}

class DecryptCommandHandler {
    async argHandler(passwords: string[], outdir: string, dryrun: boolean) {
        console.log(`decrypting${dryrun ? ' (dry run)' : ''}...`);
        for await (const file of Utils.listings(process.cwd())) {
            const { dir, name } = path.parse(file.relativePath);
            const output = path.join(outdir, dir, name + '.md');
            try {
                if (fs.lstatSync(output, { throwIfNoEntry: false })) {
                    throw new Error(`Output already exists: ${output}`);
                }

                const { text } = await decryptNote(file, passwords);
                if (!dryrun) {
                    await writeNewMarkdown(output, text);
                }
                console.log(`Decrypted : ${file.relativePath} => ${output}`);
            } catch (error) {
                console.error(`ERROR: ${file.relativePath} => ${error}`);
                process.exitCode = 1;
            }
        }
    }
}

class Utils{
    static async * walk( dir : string ) : AsyncIterableIterator<string> {
        
        for await (const d of await fs.promises.opendir(dir)) {
            const entry = path.join(dir, d.name);
            if (d.isDirectory()) {
                yield* Utils.walk(entry);
            } else if (d.isFile()){
                yield entry;
            }
        }
    }

    static async * listings( dir : string ) : AsyncIterableIterator<Listing> {
        
        for await (const p of Utils.walk( dir )) {
    
            const ext = path.extname(p).toLowerCase().slice(1);

            // exit early if not a relevant file
            if ( !Constants.ENCRYPTED_FILE_EXTENSIONS.includes( ext ) ){
                continue;
            }
            
            const relativePath = '.' + path.sep + path.relative(dir, p);
            
            yield {
                featureType: 'WholeNote',
                fullPath: p,
                relativePath: relativePath,
                extension: ext,
                content: undefined
            }

        }

    }

}

const optPasswordList : yargs.Options  = {
    demandOption: true,
    alias: ['p', 'pw'],
    describe: 'passwords to use',
    type: 'array',
}

const optListingFormat : yargs.Options = {
    alias: 'f',
    describe: 'format of the listing',
    type: 'string',
    choices: [ 'default', 'table', 'json', 'csv'],
    default: 'default',
}



yargs.default(hideBin(process.argv))
    .scriptName('mdenc')
    .usage( 'Usage: $0 [command] [options]' )

    .command( 'list', 'list all .cenc notes within the current directory', (yargs) => yargs.option( {
        format: optListingFormat
    } ), (argv) => new ListCommandHandler().argHandler(argv.format as string ) )
    
    .command(['test', 'check'], 'check that all notes can be decrypted with the given password list', (yargs) => yargs.option(  {
        passwords: optPasswordList,
        fails: {
            alias: ['f', 'fail'],
            describe: 'only list fails',
            type: 'boolean',
            default: false
        }
    } ), (argv) => new TestCommandHandler().argHandler( argv.passwords as string[], argv.fails as boolean ) )
    
    .command('decrypt', 'decrypt notes to plain text given a password list and an output directory',  (yargs) => yargs.option(  {
        passwords: optPasswordList,
        outdir: {
            alias: ['o', 'out', 'to'],
            describe: 'output directory',
            type: 'string',
            demandOption: true
        },
        dryrun: {
            alias: ['dr', 'dry'],
            describe: 'dry run',
            type: 'boolean',
            default: false
        }
    } ), (argv) => new DecryptCommandHandler().argHandler( argv.passwords as string[], argv.outdir as string, argv.dryrun !== false ) ) 
    
    .demandCommand()
    .help()
    .wrap( null )
    .example([
        ['$0 list', 'List .cenc notes within the current directory'],
        ['$0 test --passwords pw1 pw2', 'check that all notes can be decrypted with the given password list'],
        ['$0 decrypt --pw pw1 pw2 --outdir \\path\\to\\output\\', 'decrypt notes to an output directory'],
      ])
    .parse()
;
 
