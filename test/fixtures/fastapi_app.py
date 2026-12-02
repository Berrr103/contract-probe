"""A FastAPI app used to generate the OpenAPI fixture and to check end-to-end execution."""

from enum import Enum
from typing import Annotated

from fastapi import Cookie, Depends, FastAPI, File, Header, Response, UploadFile
from fastapi.security import OAuth2PasswordBearer, OAuth2PasswordRequestForm
from pydantic import BaseModel, Field

app = FastAPI(title="Fixture Shop", version="1.0.0")
oauth2 = OAuth2PasswordBearer(tokenUrl="/login")


class OrderState(str, Enum):
    open = "open"
    refunded = "refunded"


class Credentials(BaseModel):
    email: str = Field(examples=["alice@example.com"])
    password: str = Field(min_length=8)


class User(BaseModel):
    id: str
    email: str


class Address(BaseModel):
    city: str
    postal_code: str = Field(pattern=r"^\d{5}$")


class Order(BaseModel):
    id: str = Field(description="订单 ID")
    owner_id: str
    amount: float = Field(gt=0, description="订单金额，必须大于 0")
    state: OrderState
    shipping: Address | None = None


class OrderPage(BaseModel):
    items: list[Order]
    total: int
    next_cursor: str | None = None


class RefundRequest(BaseModel):
    amount: float = Field(gt=0)


class RefundResult(BaseModel):
    order_id: str
    refunded: float


@app.post("/users", response_model=User, status_code=201, tags=["users"], summary="注册用户")
def create_user(credentials: Credentials) -> User:
    return User(id="user-1", email=credentials.email)


@app.post("/login", tags=["auth"], summary="登录并获得 token")
def login(form: Annotated[OAuth2PasswordRequestForm, Depends()]) -> dict[str, str]:
    return {"access_token": "token", "token_type": "bearer"}


@app.get("/orders", response_model=OrderPage, tags=["orders"], summary="分页查询订单")
def list_orders(
    token: Annotated[str, Depends(oauth2)],
    limit: int = 20,
    cursor: str | None = None,
    state: OrderState | None = None,
    x_trace_id: Annotated[str | None, Header()] = None,
    session: Annotated[str | None, Cookie()] = None,
) -> OrderPage:
    return OrderPage(items=[], total=0)


@app.post("/orders", response_model=Order, status_code=201, tags=["orders"], summary="创建订单")
def create_order(token: Annotated[str, Depends(oauth2)], body: Order) -> Order:
    return body


@app.get("/orders/{order_id}", response_model=Order, tags=["orders"], summary="读取订单")
def read_order(token: Annotated[str, Depends(oauth2)], order_id: str) -> Order:
    return Order(id=order_id, owner_id="alice", amount=1, state=OrderState.open)


@app.post(
    "/orders/{order_id}/refund",
    response_model=RefundResult,
    tags=["orders"],
    summary="申请退款",
    description="金额大于订单原始 amount 时必须返回 400。",
)
def refund(
    token: Annotated[str, Depends(oauth2)],
    order_id: str,
    body: RefundRequest,
) -> RefundResult:
    return RefundResult(order_id=order_id, refunded=body.amount)


@app.get(
    "/orders/{order_id}/invoice",
    tags=["orders"],
    summary="下载发票",
    response_class=Response,
    responses={200: {"content": {"application/pdf": {}}}},
)
def download_invoice(token: Annotated[str, Depends(oauth2)], order_id: str) -> Response:
    return Response(content=b"%PDF-1.4 invoice", media_type="application/pdf")


@app.post("/me/avatar", tags=["users"], summary="上传头像")
def upload_avatar(
    token: Annotated[str, Depends(oauth2)],
    file: Annotated[UploadFile, File()],
) -> dict[str, str]:
    return {"file": file.filename or ""}


