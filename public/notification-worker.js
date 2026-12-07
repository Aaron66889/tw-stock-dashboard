self.addEventListener('install',()=>self.skipWaiting());
self.addEventListener('notificationclick',event=>{event.notification.close();event.waitUntil((async()=>{const windows=await self.clients.matchAll({type:'window',includeUncontrolled:true});const w=windows.find(c=>new URL(c.url).origin===self.location.origin);if(w)await w.focus();else await self.clients.openWindow('/');})());});
