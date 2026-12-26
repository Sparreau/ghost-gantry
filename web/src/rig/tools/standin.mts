// Prints the stand-in Voron 2.4 as JSON: node web/src/rig/tools/standin.mts [250|300|350]
import { voron24 } from '../standin/voron24.ts';
console.log(JSON.stringify(voron24({ size: (Number(process.argv[2]) || 350) as 350 }), null, 1));
