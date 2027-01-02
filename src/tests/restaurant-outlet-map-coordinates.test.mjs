import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
const read=relative=>readFile(path.join(root,relative),'utf8');

test('Restaurant Owner profile update validates paired coordinates and persists GeoJSON without changing activation',async()=>{
 const route=await read('src/routes/restaurant.routes.ts');const schema=await read('src/models/index.ts');
 const start=route.indexOf('router.patch("/restaurant/profile"');const end=route.indexOf('router.get("/restaurant/menu"',start);const handler=route.slice(start,end);
 assert.match(handler,/staff\.role !== "RESTAURANT_OWNER"/);assert.match(handler,/latitude: z\.number\(\)\.finite\(\)\.min\(-90\)\.max\(90\)\.optional\(\)/);assert.match(handler,/longitude: z\.number\(\)\.finite\(\)\.min\(-180\)\.max\(180\)\.optional\(\)/);assert.match(handler,/Latitude and longitude must be supplied together/);assert.match(handler,/validateCoordinate/);assert.match(handler,/coordinates: \[coordinates\.longitude, coordinates\.latitude\]/);assert.match(handler,/latitude: coordinates\.latitude, longitude: coordinates\.longitude/);assert.doesNotMatch(handler,/active:\s*true|active:\s*false/);assert.match(schema,/location: \{ type: pointSchema, required: true \}/);
});
