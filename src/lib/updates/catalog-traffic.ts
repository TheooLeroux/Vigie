type Entry={type?:string;data?:{
  timestamp?:string;requestId?:string;projectId?:string;deploymentId?:string;environment?:string;
  requestPath?:string;requestMethod?:string;httpStatus?:number;message?:string;
}};
export function homepageEvidence(rows:Entry[],logs:Entry[],project:string,deployment:string){
  const relevant=(entry:Entry)=>entry.data?.projectId===project &&
    entry.data?.deploymentId===deployment && entry.data?.environment==="preview" &&
    entry.data.requestMethod==="GET" && entry.data.requestPath==="/";
  const requests=rows.filter(e=>e.type==="request" && relevant(e)).map(e=>e.data!).filter(d=>Number.isFinite(Date.parse(d.timestamp!)) &&
    (d.httpStatus===200 || d.httpStatus!>=500 && d.httpStatus!<=599)).sort((a,b)=>Date.parse(b.timestamp!)-Date.parse(a.timestamp!));
  // Do not hide a server error on the same deployment behind a successful retry.
  const response=requests.find(d=>d.httpStatus!>=500)??requests[0];
  if(!response)return;
  const supabase=response.httpStatus!>=500 && !!response.requestId && logs.some(e=>e.type==="log" && relevant(e) &&
    e.data!.requestId===response.requestId && /URL and Key are required to create a Supabase client/i.test(e.data!.message??""));
  return {at:response.timestamp!,http:response.httpStatus!,message:supabase?
    "L’URL et la clé publique Supabase manquent en prévisualisation. Configurer un environnement de test séparé.":
    response.httpStatus===200?"L’accueil a répondu. Les opérations métier restent à valider.":"Erreur serveur sur l’accueil. Publication suspendue."};
}
