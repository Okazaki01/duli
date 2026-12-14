export const guidebookFiles = {
  'dongao-upper':'东奥会计轻一（上册）.pdf',
  'dongao-middle':'东奥会计轻一（中册）.pdf',
  'dongao-lower':'东奥会计轻一（下册）.pdf',
} as const;
export type GuideId = keyof typeof guidebookFiles;
export const guideEditions=(Object.keys(guidebookFiles) as GuideId[]).map(id=>({
  id,filename:guidebookFiles[id],title:guidebookFiles[id].slice(0,-4),
}));
export type ShelfBook={id:string;title:string;pages:number;available:boolean;pdfUrl:string};
export type ShelfFolder={id:'official'|'dongao';name:string;books:ShelfBook[]};

