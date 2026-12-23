(function(){
 if(window.SLayer)return;
 var stack=[],closing=false,reg={},REG_MAX=8;
 function keyOf(){
  try{var s=history.state;return s&&s.smL!=null?String(s.smL):null}catch(e){return null}
 }
 function baseState(){
  try{var s=history.state;return s&&typeof s==='object'?Object.assign({},s):{}}catch(e){return {}}
 }
 function hideKey(k){
  var r=reg[k];
  if(r&&r.close)r.close();
 }
 function remember(k,showUI,closeUI){
  reg[k]={show:showUI,close:closeUI};
  var ks=Object.keys(reg);
  if(ks.length>REG_MAX)for(var i=0;i<ks.length&&Object.keys(reg).length>REG_MAX;i++){
   if(stack.indexOf(ks[i])<0)delete reg[ks[i]];
  }
 }
 function open(key,showUI,closeUI,replace){
  key=String(key||'layer');
  remember(key,showUI,closeUI);
  if(stack.length&&stack[stack.length-1]===key){showUI();return}
  var s=baseState();s.smL=key;
  try{
   if(replace&&stack.length){history.replaceState(s,'');stack[stack.length-1]=key}
   else{history.pushState(s,'');stack.push(key)}
  }catch(e){if(!stack.length||stack[stack.length-1]!==key)stack.push(key)}
  showUI();
 }
 function close(){
  if(closing||!stack.length)return;
  var k=stack[stack.length-1];
  if(keyOf()!=null){
   closing=true;
   stack.pop();
   hideKey(k);
   try{history.back()}catch(e){closing=false}
  }else{
   stack.pop();
   hideKey(k);
  }
 }
 addEventListener('popstate',function(){
  closing=false;
  var k=keyOf();
  if(k!=null){
   var idx=stack.lastIndexOf(k);
   if(idx>=0){
    while(stack.length-1>idx){hideKey(stack.pop())}
    var r=reg[k];
    if(r&&r.show)r.show();
    return;
   }
   if(reg[k]){
    stack.push(k);
    reg[k].show();
    return;
   }
   try{var c=baseState();delete c.smL;history.replaceState(c,'')}catch(e){}
  }
  while(stack.length)hideKey(stack.pop());
 });
 try{
  var s0=history.state;
  if(s0&&s0.smL!=null){
   var c=Object.assign({},s0);delete c.smL;
   history.replaceState(c,'');
  }
 }catch(e){}
 window.SLayer={
  open:open,
  close:close,
  active:function(){return stack.length?stack[stack.length-1]:null}
 };
})();
