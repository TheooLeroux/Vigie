import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ManagedNodeNotice } from "../src/components/project-updates";
import { healthAt, healthUpdates } from "./project-health-fixture";

test("L’interface sépare explicitement les dépendances validées du correctif de sécurité Node non appliqué",()=>{
 const state=healthUpdates();
 state.runs[0].results[0].managedNode={provider:"vercel",version:"24.21.0",latestLts:"24.22.1",updatePending:true,securityUpdate:true,checkedAt:healthAt};
 const html=renderToStaticMarkup(createElement(ManagedNodeNotice,{run:state.runs[0]}));
 assert.match(html,/Correctif Node en attente chez Vercel/);assert.match(html,/24.21.0/);assert.match(html,/24.22.1/);
 assert.match(html,/dépendances ont été validées/);assert.match(html,/runtime dépend de Vercel et n’est pas confirmée/);
 state.runs[0].results[0].stage="failed";
 assert.doesNotMatch(renderToStaticMarkup(createElement(ManagedNodeNotice,{run:state.runs[0]})),/dépendances ont été validées/);
});
