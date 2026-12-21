import { createHmac } from 'node:crypto';
import { LazadaAdapter, lazadaPushSignature, lazadaSign } from '../../src/channels/lazada.adapter';
import { ShopeeAdapter, shopeePushSignature, shopeeSign } from '../../src/channels/shopee.adapter';
import { StubTransport } from '../../src/channels/transport';

const shopeeCreds = { host: 'https://partner.shopeemobile.com', partnerId: '1001', partnerKey: 'pk', shopId: '2002', accessToken: 'tok' };
const lazadaCreds = { host: 'https://api.lazada.com.my/rest', appKey: '123', appSecret: 'sec', accessToken: 'tok' };

describe('Shopee adapter', () => {
  it('signs shop API calls as HMAC-SHA256(partner_id + path + timestamp + access_token + shop_id)', () => {
    const expected = createHmac('sha256', 'pk').update('1001/api/v2/order/get_order_detail1700000000tok2002').digest('hex');
    expect(shopeeSign(shopeeCreds, '/api/v2/order/get_order_detail', 1700000000)).toBe(expected);
  });

  it('verifies push signatures over url|body', () => {
    const t = new StubTransport();
    const a = new ShopeeAdapter(shopeeCreds, t);
    const body = '{"code":3,"data":{"ordersn":"X"}}';
    const url = 'https://us.example/webhooks/shopee';
    expect(a.verifyPush(body, { authorization: shopeePushSignature('pk', url, body) }, url)).toBe(true);
    expect(a.verifyPush(body + ' ', { authorization: shopeePushSignature('pk', url, body) }, url)).toBe(false);
  });

  it('normalises get_order_detail and sends a signed request', async () => {
    const t = new StubTransport().on('/api/v2/order/get_order_detail', () => ({
      response: {
        order_list: [
          {
            order_sn: '240601ABC',
            order_status: 'READY_TO_SHIP',
            create_time: 1717200000,
            pay_time: 1717200060,
            buyer_user_id: 77,
            buyer_username: 'buyer1',
            item_list: [{ item_id: 1, model_id: 2, model_sku: 'TH-D-1GB-5D', model_quantity_purchased: 3, model_discounted_price: 17.64 }],
          },
        ],
      },
    }));
    const o = await new ShopeeAdapter(shopeeCreds, t, () => 1700000000).getOrder('240601ABC');
    expect(o).toMatchObject({ externalOrderId: '240601ABC', isPaid: true, buyerRef: '77', buyerPaidMyr: 52.92 });
    expect(o.lines).toEqual([{ lineRef: '1:2', sellerSku: 'TH-D-1GB-5D', externalSkuId: '2', quantity: 3, unitPriceMyr: 17.64 }]);
    const url = new URL(t.requests[0].url);
    expect(url.searchParams.get('sign')).toBe(shopeeSign(shopeeCreds, '/api/v2/order/get_order_detail', 1700000000));
    expect(url.searchParams.get('order_sn_list')).toBe('240601ABC');
  });

  it('pushes a price with update_price', async () => {
    const t = new StubTransport();
    await new ShopeeAdapter(shopeeCreds, t).updatePrice({ externalItemId: '10', externalSkuId: '20', priceMyr: 19.9 });
    expect(t.requestsTo('/api/v2/product/update_price')[0].body).toEqual({ item_id: 10, price_list: [{ model_id: 20, original_price: 19.9 }] });
  });
});

describe('Lazada adapter', () => {
  it('signs as uppercase HMAC-SHA256(apiPath + sorted k+v)', () => {
    const params = { b: '2', a: '1', sign: 'ignored' };
    const expected = createHmac('sha256', 'sec').update('/order/geta1b2').digest('hex').toUpperCase();
    expect(lazadaSign('sec', '/order/get', params)).toBe(expected);
  });

  it('verifies push signatures over app_key + body', () => {
    const a = new LazadaAdapter(lazadaCreds, new StubTransport());
    const body = '{"message_type":0}';
    expect(a.verifyPush(body, { authorization: lazadaPushSignature('123', 'sec', body) })).toBe(true);
    expect(a.verifyPush(body, { authorization: 'deadbeef' })).toBe(false);
  });

  it('normalises an order: one line per unit', async () => {
    const t = new StubTransport()
      .on('/order/get', () => ({ code: '0', data: { order_id: 555, created_at: '2026-12-01 10:00:00 +0800', statuses: ['pending'], customer_first_name: 'Ali' } }))
      .on('/order/items/get', () => ({
        code: '0',
        data: [
          { order_item_id: 1, sku: 'VN-P-5GB-7D', paid_price: '31.80' },
          { order_item_id: 2, sku: 'VN-P-5GB-7D', paid_price: '31.80' },
        ],
      }));
    const o = await new LazadaAdapter(lazadaCreds, t).getOrder('555');
    expect(o).toMatchObject({ externalOrderId: '555', isPaid: true, buyerPaidMyr: 63.6 });
    expect(o.lines.map((l) => [l.lineRef, l.sellerSku, l.quantity])).toEqual([
      ['1', 'VN-P-5GB-7D', 1],
      ['2', 'VN-P-5GB-7D', 1],
    ]);
    const req = new URL(t.requests[0].url);
    expect(req.searchParams.get('sign')).toMatch(/^[0-9A-F]{64}$/);
  });
});
