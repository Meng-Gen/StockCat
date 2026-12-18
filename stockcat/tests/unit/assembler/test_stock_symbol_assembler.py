#-*- coding: utf-8 -*-

from stockcat.assembler.stock_symbol_assembler import StockSymbolAssembler
from stockcat.common.file_utils import FileUtils
from stockcat.dao.operating_revenue_dao import OperatingRevenueDao

import datetime
import unittest

class StockSymbolAssemblerTest(unittest.TestCase):
    def setUp(self):
        self.assembler = StockSymbolAssembler()
        self.file_utils = FileUtils()

    def tearDown(self):
        self.assembler = None
        self.file_utils = None
    
    def test_assemble_stock_exchange_market(self):
        # online: http://isin.twse.com.tw/isin/C_public.jsp?strMode=2 
        path = './stockcat/tests/unit/data/stock_symbol/stock_exchange_market.html'
        param = { 'content' : self.file_utils.read_file(path) }
        dao = self.assembler.assemble(param)

        actual = dao.get_column_name_list()
        expected = [u'有價證券代號', u'名稱', u'國際證券辨識號碼(ISIN Code)', u'上市日', u'市場別', u'產業別', u'CFICode', u'備註']
        self.assertEqual(actual, expected)

        row_list = dao.get_row_list()
        self.assertEqual(row_list[0], [u'1101', u'台泥', u'TW0001101004', datetime.date(1962, 2, 9), u'上市', u'水泥工業', u'ESVUFR', u''])
        for row in row_list:
            self.assertEqual(len(row), 8)

        self.assertEqual(dao.get_release_date(), datetime.date(2015, 8, 7))

    def test_assemble_otc_market(self):
        # online: http://isin.twse.com.tw/isin/C_public.jsp?strMode=4
        path = './stockcat/tests/unit/data/stock_symbol/otc_market.html'
        param = { 'content' : self.file_utils.read_file(path) }
        dao = self.assembler.assemble(param)

        actual = dao.get_column_name_list()
        expected = [u'有價證券代號', u'名稱', u'國際證券辨識號碼(ISIN Code)', u'上市日', u'市場別', u'產業別', u'CFICode', u'備註']
        self.assertEqual(actual, expected)

        row_list = dao.get_row_list()
        self.assertEqual(row_list[0], [u'5364', u'力麗店', u'TW0005364004', datetime.date(2013, 8, 26), u'上櫃', u'其他業', u'ESVUFR', u''])
        for row in row_list:
            self.assertEqual(len(row), 8)

        self.assertEqual(dao.get_release_date(), datetime.date(2015, 8, 7))

    def test_assemble_names_with_spaces(self):
        html = (
            "<html><body>"
            "<table><h2>title</h2><h2><strong><center>最近更新日期:2026/12/18</center></strong></h2></table>"
            "<table class='h4'>"
            "<tr><td>有價證券代號及名稱</td><td>國際證券辨識號碼(ISIN Code)</td><td>上市日</td><td>市場別</td><td>產業別</td><td>CFICode</td><td>備註</td></tr>"
            "<tr><td colspan='7'>ETF</td></tr>"
            "<tr><td>00739\u3000元大MSCI A股</td><td>TW0000073906</td><td>2018/06/14</td><td>上市</td><td></td><td>CEOGEU</td><td></td></tr>"
            "<tr><td>00890B\u3000凱基ESG BBB 債 15+</td><td>TW00000890B1</td><td>2021/05/12</td><td>上櫃</td><td></td><td>CEOGDU</td><td></td></tr>"
            "</table></body></html>"
        ).encode("utf-8")
        dao = self.assembler.assemble({"content": html})
        rows = dao.get_row_list()
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[0][:2], ["00739", "元大MSCI A股"])
        self.assertEqual(rows[1][:2], ["00890B", "凱基ESG BBB 債 15+"])
