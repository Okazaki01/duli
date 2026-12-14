/** WeKnora v0.9.0 requires a summary model even for local, embedding-only imports.
 * Its API supports these imports. Keep the generation requirement for options that actually use it. */
const changes:Record<string,[string,string]>={
  '/assets/KnowledgeBaseList-DAZd0sDk.js':[
    'if(!e.summary_model_id||e.summary_model_id==="")return!1;',
    'if(!e.summary_model_id&&(e.indexing_strategy?.wiki_enabled||e.indexing_strategy?.graph_enabled))return!1;',
  ],
  '/assets/KnowledgeBase-Cl_NJUBf.js':[
    'if(!K.value||!K.value.summary_model_id)return',
    'if(!K.value||(!K.value.summary_model_id&&(K.value.indexing_strategy?.wiki_enabled||K.value.indexing_strategy?.graph_enabled)))return',
  ],
  '/assets/KnowledgeBaseEditorModal-C-3SRCLM.js':[
    ':s.value.modelConfig.llmModelId?s.value.multimodalConfig.enabled',
    ':(s.value.modelConfig.llmModelId||(s.value.type==="document"&&!s.value.indexingStrategy?.wikiEnabled&&!s.value.indexingStrategy?.graphEnabled&&!s.value.questionGenerationConfig?.enabled&&!s.value.autoTagConfig?.enabled&&!s.value.nodeExtractConfig?.enabled))?s.value.multimodalConfig.enabled',
  ],
};

export function nativeWebAdjustment(path:string){
  const change=Object.hasOwn(changes,path)?changes[path]:undefined;
  if(!change)return;
  return (source:string)=>{
    const [before,after]=change;
    if(source.split(before).length!==2)throw Error('WEKNORA_WEB_VERSION_MISMATCH');
    const result=source.replace(before,after);
    if(path.includes('/KnowledgeBaseEditorModal-')){
      // Generating suggested questions is opt-in. Basic document search only needs embeddings.
      const preset='questionGenerationConfig:{enabled:!0,questionCount:3,customInstructions:""}';
      if(result.split(preset).length!==2)throw Error('WEKNORA_WEB_PRESET_MISMATCH');
      return result.replace(preset,preset.replace('enabled:!0','enabled:!1'));
    }
    return result;
  };
}
