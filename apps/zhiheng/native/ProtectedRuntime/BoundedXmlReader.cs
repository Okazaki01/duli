using System.Xml;

sealed class BoundedNameTable : XmlNameTable
{
    readonly NameTable table=new();int count,characters;
    void Reserve(string value){if(value.Length>256||count>=512||characters+value.Length>4096)throw new XmlException("XML_NAME_BUDGET");count++;characters+=value.Length;}
    public override string Add(string value){var found=table.Get(value);if(found!=null)return found;Reserve(value);return table.Add(value);}
    public override string Add(char[] array,int offset,int length){var found=table.Get(array,offset,length);if(found!=null)return found;if(length>256)throw new XmlException("XML_NAME_BUDGET");var value=new string(array,offset,length);Reserve(value);return table.Add(value);}
    public override string? Get(string value)=>table.Get(value);
    public override string? Get(char[] array,int offset,int length)=>table.Get(array,offset,length);
}
sealed class BoundedXmlReader(XmlReader inner) : XmlReader
{
    public override bool Read(){bool result=inner.Read();if(result&&(inner.Depth>64||inner.AttributeCount>32))throw new XmlException("XML_STRUCTURE_BUDGET");return result;}
    public override void Skip(){if(NodeType==XmlNodeType.Element&&!IsEmptyElement){int depth=Depth;while(Read()&&Depth>depth){}if(!EOF)Read();}else Read();}
    public override bool CanReadValueChunk=>true;
    public override int ReadValueChunk(char[] buffer,int index,int count)=>inner.ReadValueChunk(buffer,index,count);
    public override int AttributeCount=>inner.AttributeCount;public override string BaseURI=>inner.BaseURI;public override int Depth=>inner.Depth;public override bool EOF=>inner.EOF;
    public override bool HasValue=>inner.HasValue;public override bool IsEmptyElement=>inner.IsEmptyElement;public override string LocalName=>inner.LocalName;public override XmlNameTable NameTable=>inner.NameTable;
    public override string NamespaceURI=>inner.NamespaceURI;public override XmlNodeType NodeType=>inner.NodeType;public override string Prefix=>inner.Prefix;public override ReadState ReadState=>inner.ReadState;public override string Value=>inner.Value;
    public override string? GetAttribute(string name)=>inner.GetAttribute(name);public override string? GetAttribute(string name,string? namespaceURI)=>inner.GetAttribute(name,namespaceURI);public override string GetAttribute(int index)=>inner.GetAttribute(index);
    public override bool MoveToAttribute(string name)=>inner.MoveToAttribute(name);public override bool MoveToAttribute(string name,string? namespaceURI)=>inner.MoveToAttribute(name,namespaceURI);public override bool MoveToFirstAttribute()=>inner.MoveToFirstAttribute();public override bool MoveToNextAttribute()=>inner.MoveToNextAttribute();public override bool MoveToElement()=>inner.MoveToElement();
    public override bool ReadAttributeValue()=>inner.ReadAttributeValue();public override string? LookupNamespace(string prefix)=>inner.LookupNamespace(prefix);public override void ResolveEntity()=>throw new XmlException("XML_ENTITY_DENIED");public override void Close()=>inner.Close();
    protected override void Dispose(bool disposing){if(disposing)inner.Dispose();base.Dispose(disposing);}
}
