const GOODS = [
  ['竹纤维洗碗布 10 条装', 26.9], ['不锈钢沥水架', 89], ['硅藻泥吸水杯垫', 19.8], ['手冲咖啡滤杯', 68], ['陶瓷马克杯', 39.9], ['玻璃密封罐 3 只', 45],
  ['棉麻围裙', 52], ['硅胶锅铲', 23.5], ['日式饭碗', 15.6], ['冰箱除味盒', 12.9], ['木质砧板', 76], ['保温饭盒', 118],
].map(([name, price], i) => ({ id: i + 1, name, price }));
const send = (kind, data = {}) => fetch('/post', { method: 'POST', body: JSON.stringify({ kind, ...data }) });
const bag = id => { send('cart', { id }); document.querySelector('#bag').textContent = '购物车 ' + (Number(document.querySelector('#bag').textContent.slice(4)) + 1); };
const buy = id => { send('buy', { id }); document.querySelector('#bag').textContent = '订单已提交'; };
